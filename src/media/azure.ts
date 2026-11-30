import {
  BlobSASPermissions, BlobServiceClient, generateBlobSASQueryParameters, SASProtocol,
} from '@azure/storage-blob';
import { QueueClient } from '@azure/storage-queue';
import { ComputeManagementClient } from '@azure/arm-compute';
import { DefaultAzureCredential, ManagedIdentityCredential } from '@azure/identity';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';

const signal = () => AbortSignal.timeout(12000);

@Injectable()
export class MediaAzure {
  private readonly credential = process.env.NODE_ENV === 'production'
    ? new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID })
    : new DefaultAzureCredential();
  private readonly account = process.env.AZURE_MEDIA_ACCOUNT;
  private readonly playbackAccount = process.env.AZURE_MEDIA_PLAYBACK_ACCOUNT || this.account;
  private readonly sourceContainer = process.env.AZURE_MEDIA_SOURCE_CONTAINER || 'originals';
  private readonly playbackContainer = process.env.AZURE_MEDIA_PLAYBACK_CONTAINER || 'playback';
  private readonly source = this.account ? this.blobs(this.account) : undefined;
  private readonly playback = this.playbackAccount ? this.blobs(this.playbackAccount) : undefined;
  private readonly queue = this.account ? new QueueClient(
    `https://${this.account}.queue.core.windows.net/${process.env.AZURE_MEDIA_QUEUE || 'transcode'}`, this.credential,
  ) : undefined;
  private readonly vmId = process.env.AZURE_TRANSCODER_VM_ID;
  private readonly vm = this.vmId
    ? /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Compute\/virtualMachines\/([^/]+)$/i.exec(this.vmId)
    : null;
  private readonly compute = this.vm ? new ComputeManagementClient(this.credential, this.vm[1]) : undefined;

  constructor() {
    if (this.vmId && (!this.vm || !this.queue)) {
      throw new Error('AZURE_TRANSCODER_VM_ID requires an Azure VM resource ID and AZURE_MEDIA_ACCOUNT');
    }
  }

  get queueEnabled() { return Boolean(this.queue); }
  get vmEnabled() { return Boolean(this.compute); }

  private blobs(account: string) {
    if (!/^[a-z0-9]{3,24}$/.test(account)) throw new Error('Invalid Azure storage account name');
    return new BlobServiceClient(`https://${account}.blob.core.windows.net`, this.credential);
  }

  private sourceBlob(uploadId: string) {
    if (!this.source) throw new ServiceUnavailableException('Azure media storage is not configured');
    return this.source.getContainerClient(this.sourceContainer).getBlockBlobClient(`incoming/${uploadId}/source`);
  }

  async uploadGrant(uploadId: string) {
    const blob = this.sourceBlob(uploadId);
    const begins = new Date(Date.now() - 300000);
    const expires = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const key = await this.source!.getUserDelegationKey(begins, expires, { abortSignal: signal() });
    const token = generateBlobSASQueryParameters({
      containerName: this.sourceContainer, blobName: blob.name, permissions: BlobSASPermissions.parse('cw'),
      protocol: SASProtocol.Https, startsOn: begins, expiresOn: expires,
    }, key, this.account!).toString();
    return { uploadUrl: `${blob.url}?${token}`, expiresAt: expires };
  }

  sourceUrl(uploadId: string) {
    return this.sourceBlob(uploadId).url;
  }

  async sourceProperties(uploadId: string) {
    return this.sourceBlob(uploadId).getProperties({ abortSignal: signal() });
  }

  outputPrefix(playableId: string, attemptId: string) {
    if (!this.playback) throw new ServiceUnavailableException('Azure playback storage is not configured');
    const container = this.playback.getContainerClient(this.playbackContainer);
    const path = `assets/${playableId}/${attemptId}/`;
    return { path, url: `${container.url}/${path}` };
  }

  async manifestProperties(path: string) {
    if (!this.playback) throw new ServiceUnavailableException('Azure playback storage is not configured');
    return this.playback.getContainerClient(this.playbackContainer).getBlobClient(path).getProperties({ abortSignal: signal() });
  }

  async enqueue(jobId: string) {
    if (!this.queue) throw new ServiceUnavailableException('Azure transcode queue is not configured');
    await this.queue.sendMessage(JSON.stringify({ jobId }), { messageTimeToLive: -1, abortSignal: signal() });
  }

  async powerState() {
    if (!this.vm || !this.compute) return;
    const view = await this.compute.virtualMachines.instanceView(this.vm[2], this.vm[3], { abortSignal: signal() });
    return view.statuses?.find((status) => status.code?.startsWith('PowerState/'))?.code;
  }

  async startVm() {
    if (this.vm && this.compute) {
      await this.compute.virtualMachines.beginStart(this.vm[2], this.vm[3], { abortSignal: signal() });
    }
  }

  async deallocateVm() {
    if (this.vm && this.compute) {
      await this.compute.virtualMachines.beginDeallocate(this.vm[2], this.vm[3], { abortSignal: signal() });
    }
  }
}
