import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsIn } from 'class-validator';

export class JoinChannelDto {
  @ApiProperty({ example: 'Juan Cruz' })
  @IsString()
  @IsNotEmpty()
  displayName!: string;
}

export class SendMessageDto {
  @ApiProperty({ example: 'Copy that.' })
  @IsString()
  @IsNotEmpty()
  content!: string;
}

export class RequestMicDto {
  @ApiProperty({ enum: ['PTT', 'OPEN_MIC'], example: 'PTT' })
  @IsString()
  @IsIn(['PTT', 'OPEN_MIC'])
  mode!: 'PTT' | 'OPEN_MIC';
}

export class ParticipantDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  avatar_url!: string | null;

  @ApiProperty()
  role!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  joined_at!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  service_provider!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  service_id!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  rank!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  agency!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  command_center_id!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  command_center_name!: string | null;
}

export class JoinChannelResponseDto {
  @ApiProperty()
  channelId!: string;

  @ApiProperty()
  authToken!: string;

  @ApiPropertyOptional({
    type: ParticipantDto,
    description:
      'Rich UI profile data for the connecting user. Mirrors what the ' +
      'RealtimeKit token embeds so the frontend can render identity ' +
      'immediately without a follow-up /participants call.',
  })
  profile?: ParticipantDto;
}

export class RadioQueueItemDto {
  @ApiProperty()
  queue_id!: string;

  @ApiProperty()
  channel_id!: string;

  @ApiProperty()
  status!: string;

  @ApiProperty()
  priority!: number;

  @ApiProperty()
  user_id!: string;

  @ApiProperty()
  user_name!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  responder_agency!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  requested_at!: string;
}

export class CommMessageResponseDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  channel_id!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  sender_id!: string | null;

  @ApiProperty()
  type!: string;

  @ApiProperty()
  content!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  created_at!: string;
}

export class ActiveChannelResponseDto {
  @ApiProperty()
  channel_id!: string;

  @ApiProperty()
  incident_id!: string;

  @ApiProperty()
  channel_name!: string;

  @ApiProperty()
  incident_status!: string;
}
