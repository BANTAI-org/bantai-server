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

  @ApiPropertyOptional()
  avatar_url!: string | null;

  @ApiProperty()
  role!: string;

  @ApiProperty()
  joined_at!: string;

  @ApiPropertyOptional()
  service_provider!: string | null;

  @ApiPropertyOptional()
  service_id!: string | null;

  @ApiPropertyOptional()
  rank!: string | null;

  @ApiPropertyOptional()
  agency!: string | null;

  @ApiPropertyOptional()
  command_center_id!: string | null;

  @ApiPropertyOptional()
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

  @ApiPropertyOptional()
  responder_agency!: string | null;

  @ApiProperty()
  requested_at!: string;
}

export class CommMessageResponseDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  channel_id!: string;

  @ApiPropertyOptional()
  sender_id!: string | null;

  @ApiProperty()
  type!: string;

  @ApiProperty()
  content!: string;

  @ApiProperty()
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
