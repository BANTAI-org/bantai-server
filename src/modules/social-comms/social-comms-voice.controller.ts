import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiResponse,
} from '@nestjs/swagger';
import { JwtGuard } from '../../common/guards/jwt.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/role.decorator';
import { Role } from '../../common/enums/role-enum';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { SocialVoiceService } from './social-voice.service';
import { JoinVoiceRoomDto, VoiceRoomResponseDto } from './dto/social-voice.dto';

@ApiTags('Social Comms - Voice')
@ApiBearerAuth('access-token')
@Controller('social-comms/voice')
@UseGuards(JwtGuard, RolesGuard)
export class SocialVoiceController {
  constructor(private readonly service: SocialVoiceService) {}

  @Post('join')
  @Roles(Role.DRIVER)
  @ApiOperation({
    summary: 'Join the proximity walkie-talkie',
    description:
      'Calculates the Geohash of the driver and joins them to an ephemeral WebRTC room. Room expires after 15 minutes of inactivity.',
  })
  @ApiResponse({
    status: 201,
    description: 'Successfully joined the voice room.',
    type: VoiceRoomResponseDto,
  })
  async join(
    @CurrentUser('sub') userId: string,
    @Body() dto: JoinVoiceRoomDto,
  ): Promise<VoiceRoomResponseDto> {
    return this.service.joinProximityVoice(userId, dto);
  }
}
