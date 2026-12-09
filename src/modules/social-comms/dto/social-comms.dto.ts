import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class SendMessageDto {
  @ApiProperty({
    description: 'The text content of the message',
    example: 'Good morning mga kasama! Safe rides today.',
    minLength: 1,
    maxLength: 1000,
  })
  @IsString()
  @IsNotEmpty()
  @MinLength(1)
  @MaxLength(1000)
  content!: string;
}

export class SocialChannelResponseDto {
  @ApiProperty({
    description: 'The unique identifier of the lounge',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  id!: string;

  @ApiProperty({
    description: 'The display name of the lounge',
    example: 'Angkas Lounge',
  })
  name!: string;

  @ApiProperty({
    description: 'The operator this lounge belongs to',
    example: 'angkas',
  })
  operator_name!: string;

  @ApiProperty({
    description:
      'Indicates if the requesting user is currently joined to this lounge',
    example: false,
  })
  is_joined!: boolean;
}

export class SocialMessageResponseDto {
  @ApiProperty({
    description: 'The unique identifier of the message',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  id!: string;

  @ApiProperty({
    description: 'The channel this message belongs to',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  channel_id!: string;

  @ApiProperty({
    description: 'The UUID of the user who sent the message',
    example: '22222222-2222-2222-2222-222222222222',
  })
  sender_id!: string;

  @ApiProperty({
    description: 'The full name of the user who sent the message',
    example: 'Juan Dela Cruz',
  })
  sender_name!: string;

  @ApiProperty({
    description: 'The avatar URL of the user who sent the message',
    example: 'https://example.com/avatar.jpg',
    nullable: true,
  })
  sender_avatar_url!: string | null;

  @ApiProperty({
    description: 'The message content',
    example: 'Good morning mga kasama! Safe rides today.',
  })
  content!: string;

  @ApiProperty({
    description: 'The type of message',
    enum: ['text', 'system_alert'],
    example: 'text',
  })
  type!: string;

  @ApiProperty({
    description: 'When the message was sent (ISO 8601)',
    example: '2026-12-09T10:00:00.000Z',
  })
  created_at!: string;
}
