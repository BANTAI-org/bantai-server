import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class ApproveProfileChangeRequestDto {
  @ApiPropertyOptional({ example: 'Verified against PSA.' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}
