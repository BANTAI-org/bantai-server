import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';
import { ListProfileChangeRequestsQueryDto } from './list-profile-change-requests-query.dto';

export class ListAdminProfileChangeRequestsQueryDto extends ListProfileChangeRequestsQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Required for super, ignored for admin',
  })
  @IsOptional()
  @IsUUID()
  commandCenterId?: string;
}
