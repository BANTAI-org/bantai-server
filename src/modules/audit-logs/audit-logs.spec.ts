import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { AuditLogsService } from './audit-logs.service';
import { AuditLogsRepository } from './audit-logs.repository';
import { Role } from '../../common/enums/role-enum';
import { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';
import { GetAuditLogsQueryDto } from './dto/get-audit-logs-query.dto';
import { AuditAction } from './enums/audit-action.enum';

describe('AuditLogsService', () => {
  let service: AuditLogsService;

  const mockRepo = {
    getCommandCenterIdOnId: jest.fn(),
    get: jest.fn(),
    getAll: jest.fn(),
    createAudit: jest.fn(),
  };

  const adminUser: AuthenticatedUser = {
    sub: 'admin-uuid',
    role: Role.ADMIN,
    command_center_id: 'cc-admin-uuid',
  };

  const superUser: AuthenticatedUser = {
    sub: 'super-uuid',
    role: Role.SUPER,
    // command_center_id omitted (undefined) because Super Admins aren't tied to one
  };

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditLogsService,
        { provide: AuditLogsRepository, useValue: mockRepo },
      ],
    }).compile();

    service = module.get<AuditLogsService>(AuditLogsService);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('Scoping & Authorization (resolveCommandCenterId)', () => {
    const baseQuery: GetAuditLogsQueryDto = {};

    it('Admin: falls back to JWT command_center_id when param is omitted', async () => {
      mockRepo.getAll.mockResolvedValue({ data: [], nextCursor: null });

      await service.getAllAuditLogs(adminUser, baseQuery);

      expect(mockRepo.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ commandCenterId: 'cc-admin-uuid' }),
      );
    });

    it('Admin: accepts param if it matches their JWT command_center_id', async () => {
      mockRepo.getCommandCenterIdOnId.mockResolvedValue('cc-admin-uuid');
      mockRepo.getAll.mockResolvedValue({ data: [], nextCursor: null });

      await service.getAllAuditLogs(adminUser, {
        ...baseQuery,
        commandCenterId: 'cc-admin-uuid',
      });

      expect(mockRepo.getCommandCenterIdOnId).toHaveBeenCalledWith(
        'cc-admin-uuid',
      );
      expect(mockRepo.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ commandCenterId: 'cc-admin-uuid' }),
      );
    });

    it('Admin: throws Forbidden if param does not match their JWT command_center_id', async () => {
      mockRepo.getCommandCenterIdOnId.mockResolvedValue('cc-other-uuid');

      await expect(
        service.getAllAuditLogs(adminUser, {
          ...baseQuery,
          commandCenterId: 'cc-other-uuid',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockRepo.getAll).not.toHaveBeenCalled();
    });

    it('Super: accepts any valid command_center_id param', async () => {
      mockRepo.getCommandCenterIdOnId.mockResolvedValue('cc-target-uuid');
      mockRepo.getAll.mockResolvedValue({ data: [], nextCursor: null });

      await service.getAllAuditLogs(superUser, {
        ...baseQuery,
        commandCenterId: 'cc-target-uuid',
      });

      expect(mockRepo.getCommandCenterIdOnId).toHaveBeenCalledWith(
        'cc-target-uuid',
      );
      expect(mockRepo.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ commandCenterId: 'cc-target-uuid' }),
      );
    });

    it('Super: throws NotFound if command_center_id param does not exist', async () => {
      mockRepo.getCommandCenterIdOnId.mockResolvedValue(undefined);

      await expect(
        service.getAllAuditLogs(superUser, {
          ...baseQuery,
          commandCenterId: 'cc-invalid-uuid',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('Super: throws BadRequest if command_center_id param is completely omitted', async () => {
      await expect(
        service.getAllAuditLogs(superUser, baseQuery),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('getAllAuditLogs filters', () => {
    it('passes all UI filter params correctly to the repository', async () => {
      mockRepo.getAll.mockResolvedValue({ data: [], nextCursor: null });
      mockRepo.getCommandCenterIdOnId.mockResolvedValue('cc-admin-uuid');

      const query: GetAuditLogsQueryDto = {
        commandCenterId: 'cc-admin-uuid',
        action: [AuditAction.AUTH_LOGIN],
        category: ['user_account'],
        actorId: 'actor-uuid',
        from: '2026-10-19',
        to: '2026-10-20',
        limit: 50,
        cursor: 'opaque-token',
      };

      await service.getAllAuditLogs(adminUser, query);

      expect(mockRepo.getAll).toHaveBeenCalledWith({
        commandCenterId: 'cc-admin-uuid',
        action: [AuditAction.AUTH_LOGIN],
        category: ['user_account'],
        actorId: 'actor-uuid',
        // normalizeBound anchors date-only inputs to UTC start/end of day
        from: '2026-10-19T00:00:00.000Z',
        to: '2026-10-20T23:59:59.999Z',
        limit: 50,
        cursor: 'opaque-token',
      });
    });

    it('throws BadRequest if from date is after to date', async () => {
      mockRepo.getCommandCenterIdOnId.mockResolvedValue('cc-admin-uuid');

      const query: GetAuditLogsQueryDto = {
        commandCenterId: 'cc-admin-uuid',
        from: '2026-10-20',
        to: '2026-10-19',
      };

      await expect(service.getAllAuditLogs(adminUser, query)).rejects.toThrow(
        new BadRequestException('from must be <= to'),
      );

      expect(mockRepo.getAll).not.toHaveBeenCalled();
    });
  });

  describe('getAuditLog (Single)', () => {
    it('returns a single audit log scoped to the command center', async () => {
      mockRepo.getCommandCenterIdOnId.mockResolvedValue('cc-admin-uuid');
      mockRepo.get.mockResolvedValue({
        id: 'log-uuid',
        action: AuditAction.AUTH_LOGIN,
      });

      const result = await service.getAuditLog('log-uuid', adminUser, {
        commandCenterId: 'cc-admin-uuid',
      });

      expect(result.id).toBe('log-uuid');
      expect(mockRepo.get).toHaveBeenCalledWith(
        'cc-admin-uuid',
        'log-uuid',
        undefined,
      );
    });

    it('passes createdAt down for partition pruning', async () => {
      mockRepo.getCommandCenterIdOnId.mockResolvedValue('cc-admin-uuid');
      mockRepo.get.mockResolvedValue({ id: 'log-uuid' });
      const testDate = new Date('2026-10-23T01:30:00.000Z');

      await service.getAuditLog('log-uuid', adminUser, {
        commandCenterId: 'cc-admin-uuid',
        createdAt: testDate,
      });

      expect(mockRepo.get).toHaveBeenCalledWith(
        'cc-admin-uuid',
        'log-uuid',
        testDate,
      );
    });

    it('throws NotFound if repo returns null', async () => {
      mockRepo.getCommandCenterIdOnId.mockResolvedValue('cc-admin-uuid');
      mockRepo.get.mockResolvedValue(null);

      await expect(
        service.getAuditLog('log-uuid', adminUser, {
          commandCenterId: 'cc-admin-uuid',
        }),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
