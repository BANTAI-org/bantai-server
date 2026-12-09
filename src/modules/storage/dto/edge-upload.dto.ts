import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class EdgeUploadUrlDto {
  @ApiProperty({ example: 'BANTAI-CAM-000001' })
  @IsString()
  @IsNotEmpty()
  hardware_serial!: string;

  @ApiProperty({ example: 'video/mp4' })
  @IsString()
  @IsNotEmpty()
  contentType!: string;

  @ApiProperty({ example: 'front_cam.mp4' })
  @IsString()
  @IsNotEmpty()
  fileName!: string;
}
