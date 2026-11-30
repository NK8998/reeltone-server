import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Database } from '../auth/db.js';
import { MediaAzure } from './azure.js';
import { MediaJobs } from './jobs.js';

@Injectable()
export class MediaCoordinator implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private operation?: Promise<void>;
  private nextPowerCheck = 0;
  private idleSince = 0;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(MediaAzure) private readonly azure: MediaAzure,
    @Inject(MediaJobs) private readonly jobs: MediaJobs,
  ) {}

  onModuleInit() {
    if (!this.azure.queueEnabled) return;
    const tick = () => {
      if (this.operation) return;
      this.operation = this.run().catch(() => {
        console.error('Media reconciliation failed; retrying on the next tick');
      }).finally(() => { this.operation = undefined; });
    };
    this.timer = setInterval(tick, 5000);
    this.timer.unref();
    tick();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.operation;
  }

  private async run() {
    await this.jobs.recoverExpired();
    await this.jobs.dispatch();
    if (this.azure.vmEnabled && Date.now() >= this.nextPowerCheck) {
      this.nextPowerCheck = Date.now() + 15000;
      await this.reconcileVm();
    }
  }

  private async reconcileVm() {
    const state = await this.azure.powerState();
    if (!state) return;

    const action = await this.db.transaction(async (client) => {
      // A claim takes a shared lock on this row. Close the gate before sending Azure a deallocation request.
      const { rows: [control] } = await client.query<{ draining: boolean; request_due: boolean }>(
        `SELECT draining, (power_requested_at IS NULL OR power_requested_at + interval '45 seconds' <= now()) AS request_due
         FROM media.worker_control WHERE id FOR UPDATE`,
      );
      const deallocated = state === 'PowerState/deallocated';
      if (control.draining && !deallocated) {
        if (!control.request_due || !['PowerState/running', 'PowerState/stopped'].includes(state)) return;
        await client.query('UPDATE media.worker_control SET power_requested_at = now() WHERE id');
        return 'deallocate';
      }
      if (control.draining && deallocated) {
        await client.query('UPDATE media.worker_control SET draining = false, power_requested_at = NULL WHERE id');
        this.idleSince = 0;
        console.info('Transcoder VM is stopped and deallocated');
      }

      const { rows: [{ busy, pending }] } = await client.query<{ busy: boolean; pending: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM media.jobs WHERE status = 'running' AND lease_until > now()) AS busy,
           EXISTS (SELECT 1 FROM media.jobs j JOIN media.queue_outbox o ON o.job_id = j.id
             WHERE j.status = 'queued' AND j.available_at <= now() AND o.sent_at IS NOT NULL) AS pending`,
      );
      if (busy || pending) {
        this.idleSince = 0;
        if (pending && (deallocated || state === 'PowerState/stopped') && (control.request_due || control.draining)) {
          await client.query('UPDATE media.worker_control SET power_requested_at = now() WHERE id');
          return 'start';
        }
        return;
      }

      if (!['PowerState/running', 'PowerState/stopped'].includes(state)) return;
      this.idleSince ||= Date.now();
      if (Date.now() - this.idleSince < 60000 || !control.request_due) return;
      await client.query('UPDATE media.worker_control SET draining = true, power_requested_at = now() WHERE id');
      return 'deallocate';
    });

    if (action === 'start') await this.azure.startVm();
    if (action === 'deallocate') await this.azure.deallocateVm();
  }
}
