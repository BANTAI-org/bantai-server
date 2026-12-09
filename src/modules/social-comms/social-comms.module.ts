import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { DatabaseModule } from '../../database/database.module';
import { SocialCommsChatController } from './social-comms-chat.controller';
import { SocialCommsChatService } from './social-comms-chat.service';
import { SocialCommsChatRepository } from './social-comms-chat.repository';
import { SocialCommsGateway } from './social-comms-chat.gateway';

@Module({
  imports: [ConfigModule, DatabaseModule, JwtModule.register({})],
  controllers: [SocialCommsChatController],
  providers: [
    SocialCommsChatService,
    SocialCommsChatRepository,
    SocialCommsGateway,
  ],
  exports: [SocialCommsChatService],
})
export class SocialCommsModule {}
