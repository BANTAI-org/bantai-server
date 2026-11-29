import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ProfileChangeRequestRepository } from './profile-change-request.repository';
import { SubmitProfileChangeRequestDto } from './dto/submit-profile-change-request.dto';
import { ApproveProfileChangeRequestDto } from './dto/approve-profile-change-request.dto';
import { RejectProfileChangeRequestDto } from './dto/reject-profile-change-request.dto';
import { ListProfileChangeRequestsQueryDto } from './dto/list-profile-change-requests-query.dto';
import { ListAdminProfileChangeRequestsQueryDto } from './dto/list-admin-profile-change-requests-query.dto';
import { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';
import { Role } from '../../common/enums/role-enum';

@Injectable()
export class ProfileChangeRequestService {
  private readonly logger = new Logger(ProfileChangeRequestService.name);

  constructor(private readonly repo: ProfileChangeRequestRepository) {}

  async submit(user: AuthenticatedUser, dto: SubmitProfileChangeRequestDto) {
    if (!dto.changes || Object.keys(dto.changes).length === 0) {
      throw new BadRequestException('changes must include at least one field');
    }

    const touchesName =
      'f_name' in dto.changes ||
      'l_name' in dto.changes ||
      'm_name' in dto.changes;
    if (touchesName && (!dto.reason || dto.reason.trim() === '')) {
      throw new BadRequestException(
        'reason is required when changing any part of your name.',
      );
    }

    const commandCenterId = await this.repo.getResponderCommandCenter(user.sub);
    if (!commandCenterId) {
      throw new ForbiddenException(
        'Your account is not eligible to submit profile changes (inactive or unassigned).',
      );
    }

    return this.repo.createRequest({
      responderId: user.sub,
      commandCenterId,
      changes: dto.changes,
      reason: dto.reason ?? null,
    });
  }

  async getMyPendingRequest(user: AuthenticatedUser) {
    return this.repo.findPendingByResponder(user.sub);
  }

  async cancel(user: AuthenticatedUser, requestId: string) {
    const existing = await this.repo.findById(requestId);
    if (!existing || existing.responderId !== user.sub) {
      throw new NotFoundException(
        `Profile change request "${requestId}" not found.`,
      );
    }
    if (existing.status !== 'pending') {
      throw new ConflictException(
        `Cannot cancel a request that is already ${existing.status}.`,
      );
    }

    const updated = await this.repo.updateStatus({
      id: requestId,
      status: 'cancelled',
      reviewedById: null,
      reviewerNotes: null,
    });
    if (!updated) {
      throw new ConflictException(
        'Request was reviewed by an admin before the cancellation was applied.',
      );
    }
    return updated;
  }

  async listMine(
    user: AuthenticatedUser,
    query: ListProfileChangeRequestsQueryDto,
  ) {
    return this.repo.list({
      responderId: user.sub,
      status: query.status,
      limit: query.limit,
      cursor: query.cursor,
    });
  }

  async getMine(user: AuthenticatedUser, requestId: string) {
    const existing = await this.repo.findById(requestId);
    if (!existing || existing.responderId !== user.sub) {
      throw new NotFoundException(
        `Profile change request "${requestId}" not found.`,
      );
    }
    return existing;
  }

  // ==========================================================================
  // Admin Methods
  // ==========================================================================

  async listForAdmin(
    user: AuthenticatedUser,
    query: ListAdminProfileChangeRequestsQueryDto,
  ) {
    const commandCenterId = await this.resolveAdminScope(
      user,
      query.commandCenterId,
    );
    return this.repo.list({
      commandCenterId,
      status: query.status,
      limit: query.limit,
      cursor: query.cursor,
    });
  }

  async getForAdmin(user: AuthenticatedUser, requestId: string) {
    const existing = await this.repo.findById(requestId);
    if (!existing) {
      throw new NotFoundException(
        `Profile change request "${requestId}" not found.`,
      );
    }
    this.assertReviewerInScope(user, existing.commandCenterId);
    return existing;
  }

  async approve(
    user: AuthenticatedUser,
    requestId: string,
    dto: ApproveProfileChangeRequestDto,
  ) {
    const existing = await this.repo.findById(requestId);
    if (!existing) {
      throw new NotFoundException(
        `Profile change request "${requestId}" not found.`,
      );
    }
    this.assertReviewerInScope(user, existing.commandCenterId);
    if (existing.status !== 'pending') {
      throw new ConflictException(
        `Request is already ${existing.status} and cannot be approved.`,
      );
    }

    const updated = await this.repo.updateStatus({
      id: requestId,
      status: 'approved',
      reviewedById: user.sub,
      reviewerNotes: dto.notes ?? null,
    });
    if (!updated) {
      throw new ConflictException(
        'Another reviewer acted on this request first.',
      );
    }
    return updated;
  }

  async reject(
    user: AuthenticatedUser,
    requestId: string,
    dto: RejectProfileChangeRequestDto,
  ) {
    const existing = await this.repo.findById(requestId);
    if (!existing) {
      throw new NotFoundException(
        `Profile change request "${requestId}" not found.`,
      );
    }
    this.assertReviewerInScope(user, existing.commandCenterId);
    if (existing.status !== 'pending') {
      throw new ConflictException(
        `Request is already ${existing.status} and cannot be rejected.`,
      );
    }

    const updated = await this.repo.updateStatus({
      id: requestId,
      status: 'rejected',
      reviewedById: user.sub,
      reviewerNotes: dto.notes,
    });
    if (!updated) {
      throw new ConflictException(
        'Another reviewer acted on this request first.',
      );
    }
    return updated;
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  private assertReviewerInScope(
    user: AuthenticatedUser,
    targetCommandCenterId: string,
  ): void {
    if (user.role === Role.SUPER) return;
    if (user.role !== Role.ADMIN) {
      throw new ForbiddenException(
        'Only admins and super users may review profile change requests.',
      );
    }
    if (!user.command_center_id) {
      throw new ForbiddenException('No command center assigned to this user.');
    }
    if (user.command_center_id !== targetCommandCenterId) {
      throw new ForbiddenException(
        'You can only review requests belonging to your own command center.',
      );
    }
  }

  private async resolveAdminScope(
    user: AuthenticatedUser,
    requested?: string,
  ): Promise<string> {
    if (user.role === Role.SUPER) {
      if (!requested) {
        throw new BadRequestException(
          'commandCenterId is required for super users.',
        );
      }
      const exists = await this.repo.getCommandCenterIdOnId(requested);
      if (!exists) {
        throw new NotFoundException(`Command center "${requested}" not found.`);
      }
      return exists;
    }

    if (!user.command_center_id) {
      this.logger.warn(
        `User ${user.sub} (role: ${user.role}) has no command_center_id in token.`,
      );
      throw new ForbiddenException('No command center assigned to this user.');
    }
    return user.command_center_id;
  }
}
