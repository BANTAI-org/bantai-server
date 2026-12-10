import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../redis/provider/redis.provider';
import { SocialRealtimeKitService } from './social-realtimekit.service';
import { JoinVoiceRoomDto, VoiceRoomResponseDto } from './dto/social-voice.dto';

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

function encodeGeohash(lat: number, lon: number, precision = 6): string {
  let idx = 0;
  let bit = 0;
  let evenBit = true;
  let geohash = '';
  let latMin = -90,
    latMax = 90,
    lonMin = -180,
    lonMax = 180;

  while (geohash.length < precision) {
    if (evenBit) {
      const lonMid = (lonMin + lonMax) / 2;
      if (lon >= lonMid) {
        idx = idx * 2 + 1;
        lonMin = lonMid;
      } else {
        idx = idx * 2;
        lonMax = lonMid;
      }
    } else {
      const latMid = (latMin + latMax) / 2;
      if (lat >= latMid) {
        idx = idx * 2 + 1;
        latMin = latMid;
      } else {
        idx = idx * 2;
        latMax = latMid;
      }
    }
    evenBit = !evenBit;
    if (++bit === 5) {
      geohash += BASE32.charAt(idx);
      bit = 0;
      idx = 0;
    }
  }
  return geohash;
}

@Injectable()
export class SocialVoiceService {
  private readonly logger = new Logger(SocialVoiceService.name);
  private readonly ROOM_TTL_SECONDS = 15 * 60;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly realtimeKit: SocialRealtimeKitService,
  ) {}

  async joinProximityVoice(
    userId: string,
    dto: JoinVoiceRoomDto,
  ): Promise<VoiceRoomResponseDto> {
    const geohash = encodeGeohash(dto.latitude, dto.longitude, 6);
    const redisKey = `social:voice:room:${geohash}`;
    const lockKey = `social:voice:lock:${geohash}`;

    let meetingId = await this.redis.get(redisKey);

    if (!meetingId) {
      // 🚨 RACE CONDITION FIX: Try to acquire a lock for 5 seconds
      const lockAcquired = await this.redis.set(lockKey, '1', 'EX', 5, 'NX');

      if (lockAcquired === 'OK') {
        // We got the lock, it's safe to create the room
        try {
          const title = `Proximity Radio - ${geohash}`;
          meetingId = await this.realtimeKit.createMeeting(title);
          await this.redis.set(
            redisKey,
            meetingId,
            'EX',
            this.ROOM_TTL_SECONDS,
          );
          this.logger.log(
            `Created new voice room for geohash ${geohash}: ${meetingId}`,
          );
        } finally {
          await this.redis.del(lockKey);
        }
      } else {
        // Another server/request is currently creating the room. Wait a moment and check again.
        await new Promise((resolve) => setTimeout(resolve, 500));
        meetingId = await this.redis.get(redisKey);

        if (!meetingId) {
          // If it's still missing after waiting, something failed. Throw an error.
          throw new Error('Failed to create voice room. Please try again.');
        }
      }
    } else {
      // Room exists, just refresh the TTL
      await this.redis.expire(redisKey, this.ROOM_TTL_SECONDS);
    }

    // 4. Generate the participant token
    const authToken = await this.realtimeKit.generateParticipantToken(
      meetingId,
      userId,
      dto.displayName,
    );

    return { geohash, meetingId, authToken };
  }
}
