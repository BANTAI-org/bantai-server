import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { DatabaseModule } from '../../database/database.module';
import { RedisModule } from '../redis/redis.module';

import { SocialCommsChatController } from './social-comms-chat.controller';
import { SocialCommsChatService } from './social-comms-chat.service';
import { SocialCommsChatRepository } from './social-comms-chat.repository';
import { SocialCommsGateway } from './social-comms-chat.gateway';

import { SocialVoiceController } from './social-comms-voice.controller';
import { SocialVoiceService } from './social-voice.service';
import { SocialRealtimeKitService } from './social-realtimekit.service';
import { SocialVoiceGateway } from './social-voice.gateway'; // <-- Import

@Module({
  imports: [ConfigModule, DatabaseModule, RedisModule, JwtModule.register({})],
  controllers: [SocialCommsChatController, SocialVoiceController],
  providers: [
    SocialCommsChatService,
    SocialCommsChatRepository,
    SocialCommsGateway,

    SocialVoiceService,
    SocialRealtimeKitService,
    SocialVoiceGateway,
  ],
  exports: [SocialCommsChatService],
})
export class SocialCommsModule {}
