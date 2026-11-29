import { Module } from '@nestjs/common';
import { ProfileChangeRequestController } from './profile-change-request.controller';
import { ProfileChangeRequestService } from './profile-change-request.service';
import { ProfileChangeRequestRepository } from './profile-change-request.repository';
import { DatabaseModule } from '../../database/database.module'; // Adjust path if your DatabaseModule is elsewhere

@Module({
  imports: [DatabaseModule],
  controllers: [ProfileChangeRequestController],
  providers: [ProfileChangeRequestService, ProfileChangeRequestRepository],
  exports: [ProfileChangeRequestService],
})
export class ProfileChangeRequestModule {}
