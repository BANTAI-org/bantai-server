import { ApiProperty } from '@nestjs/swagger';
import { IsLatitude, IsLongitude, IsNotEmpty, IsString } from 'class-validator';

export class JoinVoiceRoomDto {
  @ApiProperty({ example: 14.676 })
  @IsLatitude()
  latitude!: number;

  @ApiProperty({ example: 121.0437 })
  @IsLongitude()
  longitude!: number;

  @ApiProperty({ example: 'Juan Dela Cruz' })
  @IsString()
  @IsNotEmpty()
  displayName!: string;
}

export class VoiceRoomResponseDto {
  @ApiProperty({ example: 'wdw4g2' })
  geohash!: string;

  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  meetingId!: string;

  @ApiProperty({ example: 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9...' })
  authToken!: string;
}
