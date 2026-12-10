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
export class SocialRealtimeKitService {
  private readonly logger = new Logger(SocialRealtimeKitService.name);
  private readonly accountId: string;
  private readonly appId: string;
  private readonly apiToken: string;
  private readonly baseUrl: string;

  constructor(private readonly configService: ConfigService) {
    this.accountId = this.configService.getOrThrow<string>(
      'CLOUDFLARE_ACCOUNT_ID',
    );
    this.appId = this.configService.getOrThrow<string>(
      'CLOUDFLARE_SOCIAL_REALTIME_APP_ID',
    );
    this.apiToken = this.configService.getOrThrow<string>(
      'CLOUDFLARE_SOCIAL_REALTIME_API_TOKEN',
    );

    this.baseUrl = `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/realtime/kit/${this.appId}`;
  }

  async createMeeting(title: string): Promise<string> {
    try {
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

      if (!response.ok || !json.success || !json.data?.id) {
        this.logger.error(
          '🔴 CLOUDFLARE SOCIAL API ERROR:',
          JSON.stringify(json, null, 2),
        );
        throw new InternalServerErrorException(
          'Failed to initialize social voice channel',
        );
      }

      return json.data.id;
    } catch (error) {
      // Catch network errors (e.g., fetch failed)
      if (error instanceof InternalServerErrorException) throw error;
      this.logger.error('🔴 CLOUDFLARE NETWORK ERROR:', error);
      throw new InternalServerErrorException(
        'Voice provider is currently unreachable',
      );
    }
  }

  async generateParticipantToken(
    meetingId: string,
    userId: string,
    userName: string,
  ): Promise<string> {
    try {
      const response = await fetch(
        `${this.baseUrl}/meetings/${meetingId}/participants`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: userName,
            preset_name: 'voice_preset',
            custom_participant_id: userId,
          }),
        },
      );

      const json = (await response.json()) as CloudflareApiResponse<{
        token: string;
      }>;

      if (!response.ok || !json.success || !json.data?.token) {
        this.logger.error(
          `🔴 CLOUDFLARE SOCIAL TOKEN ERROR:`,
          JSON.stringify(json, null, 2),
        );
        throw new InternalServerErrorException(
          'Failed to join social voice channel',
        );
      }

      return json.data.token;
    } catch (error) {
      if (error instanceof InternalServerErrorException) throw error;
      this.logger.error('🔴 CLOUDFLARE NETWORK ERROR:', error);
      throw new InternalServerErrorException(
        'Voice provider is currently unreachable',
      );
    }
  }
}
