import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsNotEmptyObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class ProfileChangeDiffDto {
  @ApiPropertyOptional({ example: 'Juan' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  f_name?: string;

  @ApiPropertyOptional({ example: 'Dela Cruz' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  l_name?: string;

  @ApiPropertyOptional({ example: 'Reyes', nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  m_name?: string | null;

  @ApiPropertyOptional({ example: 'juan@example.com' })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  email?: string;

  @ApiPropertyOptional({ example: '+639171234567', nullable: true })
  @IsOptional()
  @IsString()
  m_number?: string | null;

  @ApiPropertyOptional({ example: 'https://...', nullable: true })
  @IsOptional()
  @IsString()
  avatar_url?: string | null;

  @ApiPropertyOptional({ example: 'C5-12', nullable: true })
  @IsOptional()
  @IsString()
  call_sign?: string | null;

  @ApiPropertyOptional({ example: 'PCpl' })
  @IsOptional()
  @IsString()
  rank?: string;

  @ApiPropertyOptional({ example: 'Station 3', nullable: true })
  @IsOptional()
  @IsString()
  unit?: string | null;
}

export class SubmitProfileChangeRequestDto {
  @ApiProperty({ type: ProfileChangeDiffDto })
  @ValidateNested()
  @Type(() => ProfileChangeDiffDto)
  @IsNotEmptyObject()
  changes!: ProfileChangeDiffDto;

  @ApiPropertyOptional({ example: 'Legal name change per PSA correction.' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}
