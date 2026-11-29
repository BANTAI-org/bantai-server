import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class RejectProfileChangeRequestDto {
  @ApiProperty({ example: 'Document is blurry, please resubmit.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  notes!: string;
}
