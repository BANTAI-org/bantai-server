import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsNotEmpty, IsString } from 'class-validator'; // <-- ADD THIS

export class JoinChannelDto {
  @ApiProperty({ example: 'JOY-0871' })
  @IsString() // <-- ADD THIS
  @IsNotEmpty() // <-- ADD THIS
  displayName!: string;
}

export class SendMessageDto {
  @ApiProperty({ example: 'I am approaching the scene.' })
  @IsString() // <-- ADD THIS
  @IsNotEmpty() // <-- ADD THIS
  content!: string;
}

export class JoinChannelResponseDto {
  @ApiProperty()
  channelId!: string;

  @ApiProperty()
  authToken!: string;
}

export class ParticipantDto {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174000' })
  id!: string;

  @ApiProperty({ example: 'Juan Dela Cruz' })
  name!: string;

  @ApiProperty({
    type: String,
    example: 'https://...',
    nullable: true,
    required: false,
  })
  avatar_url!: string | null;

  @ApiProperty({ enum: ['observer', 'responder', 'peer'] })
  role!: string;

  @ApiProperty({ example: '2026-11-17T08:00:00.000Z' })
  joined_at!: string;

  @ApiProperty({
    type: String,
    example: 'angkas',
    nullable: true,
    required: false,
    description: 'Only for peers',
  })
  service_provider?: string | null;

  @ApiProperty({
    type: String,
    example: 'DRV-12345',
    nullable: true,
    required: false,
    description: 'Only for peers',
  })
  service_id?: string | null;

  @ApiProperty({
    type: String,
    example: 'PCPT',
    nullable: true,
    required: false,
    description: 'Only for responders',
  })
  rank?: string | null;

  @ApiProperty({
    type: String,
    example: 'police',
    nullable: true,
    required: false,
    description: 'Only for responders',
  })
  agency?: string | null;

  @ApiProperty({
    type: String,
    example: 'uuid',
    nullable: true,
    required: false,
    description: 'Only for responders',
  })
  command_center_id?: string | null;

  @ApiProperty({
    type: String,
    example: 'Station 5',
    nullable: true,
    required: false,
    description: 'Only for responders',
  })
  command_center_name?: string | null;
}

export class RadioQueueItemDto {
  @ApiProperty()
  queue_id!: string;

  @ApiProperty()
  user_id!: string;

  @ApiProperty()
  user_name!: string;

  @ApiProperty({ enum: ['requested', 'speaking'] })
  status!: string;

  @ApiProperty()
  priority!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    required: false,
  })
  responder_agency!: string | null;

  @ApiProperty()
  requested_at!: string;
}

export class CommMessageResponseDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  channel_id!: string;

  @ApiProperty()
  sender_id!: string;

  @ApiProperty({ enum: ['text', 'system_alert', 'location_share'] })
  type!: string;

  @ApiProperty()
  content!: string;

  @ApiProperty()
  created_at!: string;
}

export class ActiveChannelResponseDto {
  @ApiProperty({ example: 'uuid' })
  channel_id!: string;

  @ApiProperty({ example: 'uuid' })
  incident_id!: string;

  @ApiProperty({ example: 'Incident 8a3f - COLLISION' })
  channel_name!: string;

  @ApiProperty({ example: 'ON_SCENE' })
  incident_status!: string;
}

export class RequestMicDto {
  @ApiProperty({
    enum: ['PTT', 'OPEN_MIC'],
    example: 'PTT',
    description:
      'Open Mic is strictly reserved for victims of a HAZARD (e.g., gun/blade) to allow hands-free communication.',
  })
  @IsEnum(['PTT', 'OPEN_MIC']) // <-- ADD THIS
  mode!: 'PTT' | 'OPEN_MIC';
}
