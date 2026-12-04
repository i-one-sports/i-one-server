import { Controller, Post, Headers, Body, RawBodyRequest, Req, Param } from '@nestjs/common';
import { Request } from 'express';
import { WebhookService } from '../services/webhook.service';

// One URL per provider: /webhooks/paystack (unchanged), later /webhooks/<name>.
// The provider named in the URL checks the signature and parses the event.
@Controller('webhooks')
export class WebhookController {
  constructor(private readonly webhookService: WebhookService) {}

  @Post(':provider')
  async providerWebhook(
    @Param('provider') provider: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() body: unknown,
    @Req() req: RawBodyRequest<Request>,
  ) {
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(body);
    return await this.webhookService.handleWebhook(provider, headers, body, rawBody);
  }
}
