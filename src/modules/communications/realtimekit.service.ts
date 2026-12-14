import {
  Injectable,
  Logger,
  InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

interface CloudflareApiResponse<T> {
  success: boolean;
  data: T;
  errors: unknown[];
  messages: unknown[];
}

@Injectable()
export class RealtimeKitService {
  private readonly logger = new Logger(RealtimeKitService.name);
  private readonly accountId: string;
  private readonly appId: string;
  private readonly apiToken: string;
  private readonly baseUrl: string;

  constructor(private readonly configService: ConfigService) {
    this.accountId = this.configService.getOrThrow<string>(
      'CLOUDFLARE_ACCOUNT_ID',
    );
    this.appId = this.configService.getOrThrow<string>(
      'CLOUDFLARE_REALTIME_APP_ID',
    );
    this.apiToken = this.configService.getOrThrow<string>(
      'CLOUDFLARE_REALTIME_API_TOKEN',
    );

    this.baseUrl = `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/realtime/kit/${this.appId}`;
  }

  async createMeeting(title: string): Promise<string> {
    this.logger.log(`Creating Cloudflare meeting: ${title}`);

    const response = await fetch(`${this.baseUrl}/meetings`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title }),
    });

    const json = (await response.json()) as CloudflareApiResponse<{
      id: string;
    }>;

    if (!response.ok || !json.success) {
      this.logger.error(
        '🔴 CLOUDFLARE API ERROR:',
        JSON.stringify(json, null, 2),
      );
      throw new InternalServerErrorException(
        'Failed to initialize voice channel',
      );
    }

    if (!json.data || !json.data.id) {
      this.logger.error(
        '🔴 CLOUDFLARE RETURNED INVALID FORMAT:',
        JSON.stringify(json, null, 2),
      );
      throw new InternalServerErrorException(
        'Invalid Cloudflare response format',
      );
    }

    return json.data.id;
  }

  async generateParticipantToken(
    meetingId: string,
    userId: string,
    userName: string,
    // FIXED: `object` (not `Record<string, unknown>`) so class instances
    // like ParticipantDto can be passed without needing an index signature.
    customParticipantData?: object,
  ): Promise<string> {
    const body: Record<string, unknown> = {
      name: userName,
      preset_name: 'voice_preset',
      custom_participant_id: userId,
    };

    if (customParticipantData) {
      body.custom_participant_data = customParticipantData;
    }

    const response = await fetch(
      `${this.baseUrl}/meetings/${meetingId}/participants`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    );

    const json = (await response.json()) as CloudflareApiResponse<{
      token: string;
    }>;

    if (!response.ok || !json.success) {
      this.logger.error(
        `🔴 CLOUDFLARE TOKEN ERROR for ${userId}:`,
        JSON.stringify(json, null, 2),
      );
      this.logger.error(`Sent body:`, JSON.stringify(body, null, 2));
      throw new InternalServerErrorException('Failed to join voice channel');
    }

    if (!json.data || !json.data.token) {
      this.logger.error(
        `🔴 CLOUDFLARE RETURNED INVALID TOKEN FORMAT:`,
        JSON.stringify(json, null, 2),
      );
      throw new InternalServerErrorException('Invalid Cloudflare token format');
    }

    return json.data.token;
  }

  async removeParticipant(
    meetingId: string,
    participantId: string,
  ): Promise<void> {
    const response = await fetch(
      `${this.baseUrl}/meetings/${meetingId}/participants/${participantId}`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
        },
      },
    );

    if (!response.ok) {
      this.logger.warn(`Failed to remove participant ${participantId}`);
    }
  }
}
