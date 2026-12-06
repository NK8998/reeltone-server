import { ArgumentsHost, BadRequestException, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import type { Response } from 'express';
import { page } from './views.js';

export class ExpiredSignIn extends BadRequestException {}

@Catch(HttpException)
export class AuthFormErrorFilter implements ExceptionFilter {
  catch(error: HttpException, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const status = error.getStatus();
    const expired = error instanceof ExpiredSignIn;
    const limited = status === 429;
    const title = expired ? 'Sign-in expired' : limited ? 'Too many attempts' : 'Could not continue';
    const description = expired ? 'Return to your ReelTone app to start sign-in again.'
      : limited ? 'Wait a few minutes and try again.' : 'Open your ReelTone app to start again.';
    response.status(status).send(page(title, '<a class="button" href="/">Open ReelTone apps</a>', { description }));
  }
}
