import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ProfileChangeRequestService } from './profile-change-request.service';
import { SubmitProfileChangeRequestDto } from './dto/submit-profile-change-request.dto';
import { ApproveProfileChangeRequestDto } from './dto/approve-profile-change-request.dto';
import { RejectProfileChangeRequestDto } from './dto/reject-profile-change-request.dto';
import { ListProfileChangeRequestsQueryDto } from './dto/list-profile-change-requests-query.dto';
import { ListAdminProfileChangeRequestsQueryDto } from './dto/list-admin-profile-change-requests-query.dto';
import { JwtGuard } from '../../common/guards/jwt.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/role.decorator';
import { ApiRoles } from '../../common/decorators/api-roles.decorator';
import { Role } from '../../common/enums/role-enum';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';

@Controller('profile-change-requests')
@UseGuards(JwtGuard, RolesGuard)
@ApiTags('Profile Change Requests')
@ApiBearerAuth('access-token')
export class ProfileChangeRequestController {
  constructor(private readonly service: ProfileChangeRequestService) {}

  // ==========================================================================
  // RESPONDER ENDPOINTS
  // ==========================================================================

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Roles(Role.RESPONDER)
  @ApiRoles(Role.RESPONDER)
  @ApiOperation({
    summary: 'Submit a new profile change request',
    description:
      "Submits a change request to the responder's own command center for review. `changes` must be a non-empty object with only allowed keys. `reason` is required when changing any name field.",
  })
  @ApiBody({ type: SubmitProfileChangeRequestDto })
  @ApiResponse({
    status: 201,
    description: 'Request created in `pending` status.',
  })
  @ApiResponse({
    status: 400,
    description:
      'Invalid shape, empty changes, or missing reason for name change.',
  })
  @ApiResponse({
    status: 403,
    description: 'Responder inactive or unassigned to a command center.',
  })
  @ApiResponse({
    status: 409,
    description: 'A pending request already exists for this responder.',
  })
  async submit(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SubmitProfileChangeRequestDto,
  ) {
    return this.service.submit(user, dto);
  }

  @Get()
  @Roles(Role.RESPONDER)
  @ApiRoles(Role.RESPONDER)
  @ApiOperation({ summary: 'List my profile change requests' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['pending', 'approved', 'rejected', 'cancelled'],
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Default 20, max 100.',
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    type: String,
    description: 'Opaque pagination cursor.',
  })
  @ApiResponse({ status: 200, description: 'Paginated list returned.' })
  async listMine(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListProfileChangeRequestsQueryDto,
  ) {
    return this.service.listMine(user, query);
  }

  @Get('pending')
  @Roles(Role.RESPONDER)
  @ApiRoles(Role.RESPONDER)
  @ApiOperation({
    summary: 'Get my pending profile change request, if any',
    description:
      'Convenience endpoint to render a "you have a pending change" badge. Returns `null` if none.',
  })
  @ApiResponse({
    status: 200,
    description: 'Pending request returned, or `null`.',
  })
  async getMyPending(@CurrentUser() user: AuthenticatedUser) {
    return this.service.getMyPendingRequest(user);
  }

  @Get(':id')
  @Roles(Role.RESPONDER)
  @ApiRoles(Role.RESPONDER)
  @ApiOperation({ summary: 'Get one of my profile change requests' })
  @ApiParam({ name: 'id', description: 'Profile change request UUID.' })
  @ApiResponse({ status: 200, description: 'Request returned.' })
  @ApiResponse({
    status: 404,
    description: 'Not found, or not owned by the caller.',
  })
  async getMine(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.getMine(user, id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.RESPONDER)
  @ApiRoles(Role.RESPONDER)
  @ApiOperation({
    summary: 'Cancel a pending profile change request',
    description:
      'Cancels a request that is still `pending`. Returns 409 if an admin already reviewed it.',
  })
  @ApiParam({ name: 'id', description: 'Profile change request UUID.' })
  @ApiResponse({ status: 200, description: 'Request cancelled.' })
  @ApiResponse({
    status: 404,
    description: 'Not found, or not owned by the caller.',
  })
  @ApiResponse({ status: 409, description: 'Request is no longer pending.' })
  async cancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.cancel(user, id);
  }

  // ==========================================================================
  // ADMIN / SUPER ENDPOINTS
  // ==========================================================================

  @Get('admin/list')
  @Roles(Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.ADMIN, Role.SUPER)
  @ApiOperation({
    summary: 'List profile change requests in my scope',
    description:
      'Admins are scoped to their own CC; super callers must pass `?commandCenterId=`. Use `?status=pending` for the review queue.',
  })
  @ApiQuery({
    name: 'commandCenterId',
    required: false,
    type: String,
    description: 'Required for `super`; ignored for `admin`.',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['pending', 'approved', 'rejected', 'cancelled'],
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Default 20, max 100.',
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiResponse({ status: 200, description: 'Paginated list returned.' })
  @ApiResponse({
    status: 400,
    description: 'Super caller did not supply `commandCenterId`.',
  })
  @ApiResponse({
    status: 404,
    description: 'Super caller supplied an unknown `commandCenterId`.',
  })
  async listAdmin(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListAdminProfileChangeRequestsQueryDto,
  ) {
    return this.service.listForAdmin(user, query);
  }

  @Get('admin/:id')
  @Roles(Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.ADMIN, Role.SUPER)
  @ApiOperation({ summary: 'Get a specific request for review' })
  @ApiParam({ name: 'id', description: 'Profile change request UUID.' })
  @ApiResponse({ status: 200, description: 'Request returned.' })
  @ApiResponse({
    status: 404,
    description: "Not found, or outside caller's scope.",
  })
  async getAdmin(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.getForAdmin(user, id);
  }

  @Post('admin/:id/approve')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.ADMIN, Role.SUPER)
  @ApiOperation({
    summary: 'Approve a pending profile change request',
    description:
      'Applies the change, writes the audit row, and notifies the responder in the SAME transaction (via DB triggers).',
  })
  @ApiParam({ name: 'id', description: 'Profile change request UUID.' })
  @ApiBody({ type: ApproveProfileChangeRequestDto })
  @ApiResponse({ status: 200, description: 'Request approved and applied.' })
  @ApiResponse({
    status: 403,
    description: "Caller is not the admin of this request's command center.",
  })
  @ApiResponse({
    status: 409,
    description:
      'Request is already reviewed, or another admin beat you to it.',
  })
  async approve(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveProfileChangeRequestDto,
  ) {
    return this.service.approve(user, id, dto);
  }

  @Post('admin/:id/reject')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.ADMIN, Role.SUPER)
  @ApiOperation({
    summary: 'Reject a pending profile change request',
    description:
      "The reason is required and will be delivered verbatim to the responder's inbox.",
  })
  @ApiParam({ name: 'id', description: 'Profile change request UUID.' })
  @ApiBody({ type: RejectProfileChangeRequestDto })
  @ApiResponse({ status: 200, description: 'Request rejected.' })
  @ApiResponse({
    status: 403,
    description: "Caller is not the admin of this request's command center.",
  })
  @ApiResponse({ status: 409, description: 'Request is already reviewed.' })
  async reject(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectProfileChangeRequestDto,
  ) {
    return this.service.reject(user, id, dto);
  }
}
