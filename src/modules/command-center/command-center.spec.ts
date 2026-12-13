import { Test, TestingModule } from '@nestjs/testing';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { CommandCenterService } from './command-center.service';
import { CommandCenterRepository } from './command-center.repository';
import { EmailService } from '../email/email.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { AuthService } from '../auth/auth.service';
import { Role } from '../../common/enums/role-enum';
import { AuditAction } from '../audit-logs/enums/audit-action.enum';
import { CCEnum } from './enums/cc.enum';

describe('CommandCenterService', () => {
  let service: CommandCenterService;

  const mockRepo = {
    findActorScope: jest.fn(),
    createBranch: jest.fn(),
    findById: jest.fn(),
    updateBranch: jest.fn(),
    deleteBranch: jest.fn(),
    viewAll: jest.fn(),
    searchResponders: jest.fn(),
    findActorsInBranch: jest.fn(),
    deactivateResponder: jest.fn(),
    activateResponder: jest.fn(),
    setForSessionRevoke: jest.fn(),
    setForForcedPasswordReset: jest.fn(),
    updateEmail: jest.fn(),
    findResponderInBranch: jest.fn(),
    reassignResponderBranch: jest.fn(),
  };

  const mockEmail = { sendPasswordResetEmail: jest.fn() };
  const mockAudit = { createAudit: jest.fn() };
  const mockAuth = { createActivationToken: jest.fn() };

  const adminActor = {
    role: Role.ADMIN,
    command_center_id: 'cc-1',
  };
  const superActor = {
    role: Role.SUPER,
    command_center_id: null,
  };

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommandCenterService,
        { provide: CommandCenterRepository, useValue: mockRepo },
        { provide: EmailService, useValue: mockEmail },
        { provide: AuditLogsService, useValue: mockAudit },
        { provide: AuthService, useValue: mockAuth },
      ],
    }).compile();

    service = module.get<CommandCenterService>(CommandCenterService);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('RBAC (assertBranchAccess)', () => {
    it('allows SUPER admin to access any branch', async () => {
      mockRepo.findActorScope.mockResolvedValue(superActor);
      mockRepo.searchResponders.mockResolvedValue({
        data: [],
        nextCursor: null,
      });

      await expect(
        service.filterResponders('actor-id', 'any-cc-id', {}),
      ).resolves.toBeDefined();
    });

    it('allows ADMIN to access their own branch', async () => {
      mockRepo.findActorScope.mockResolvedValue(adminActor);
      mockRepo.searchResponders.mockResolvedValue({
        data: [],
        nextCursor: null,
      });

      await expect(
        service.filterResponders('actor-id', 'cc-1', {}),
      ).resolves.toBeDefined();
    });

    it('forbids ADMIN from accessing another branch', async () => {
      mockRepo.findActorScope.mockResolvedValue(adminActor);

      await expect(
        service.filterResponders('actor-id', 'cc-2', {}),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('CRUD Operations', () => {
    it('create() sanitizes strings and logs audit', async () => {
      mockRepo.createBranch.mockResolvedValue({ id: 'new-cc' });

      await service.create(
        {
          name: '  Test   CC  ',
          branch: ' Branch  ',
          type: CCEnum.BARANGAY,
          location: { latitude: 0, longitude: 0 },
        },
        'actor-id',
      );

      expect(mockRepo.createBranch).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'test cc', branch: 'branch' }),
      );
      expect(mockAudit.createAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: AuditAction.CREATE_CC }),
      );
    });

    it('delete() maps FK violations to 409 Conflict', async () => {
      mockRepo.deleteBranch.mockRejectedValue({ code: '23503' }); // FK violation

      await expect(service.delete('cc-id', 'actor-id')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('Responder Actions', () => {
    it('deactivateResponder() throws 404 if repository returns false', async () => {
      mockRepo.findActorScope.mockResolvedValue(superActor);
      mockRepo.deactivateResponder.mockResolvedValue(false);

      await expect(
        service.deactivateResponder('actor-id', 'cc-id', 'resp-id'),
      ).rejects.toThrow(NotFoundException);
    });

    it('reassignResponderBranch() requires SUPER role', async () => {
      mockRepo.findActorScope.mockResolvedValue(adminActor);

      await expect(
        service.reassignResponderBranch('actor-id', 'cc-1', 'resp-id', {
          targetCommandCenterId: 'cc-2',
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('reassignResponderBranch() fails if target CC does not exist', async () => {
      mockRepo.findActorScope.mockResolvedValue(superActor);
      mockRepo.findById.mockResolvedValue(null); // Target CC not found

      await expect(
        service.reassignResponderBranch('actor-id', 'cc-1', 'resp-id', {
          targetCommandCenterId: 'cc-2',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('reassignResponderBranch() calls repo if target is valid', async () => {
      mockRepo.findActorScope.mockResolvedValue(superActor);
      mockRepo.findById.mockResolvedValue({ id: 'cc-2' });
      mockRepo.reassignResponderBranch.mockResolvedValue('cc-1');

      await expect(
        service.reassignResponderBranch('actor-id', 'cc-1', 'resp-id', {
          targetCommandCenterId: 'cc-2',
        }),
      ).resolves.toBe('cc-2');

      expect(mockRepo.reassignResponderBranch).toHaveBeenCalledWith(
        'resp-id',
        'cc-1',
        'cc-2',
      );
    });
  });

  describe('Email Update & Activation', () => {
    it('updateEmail() throws 404 if responder not in branch', async () => {
      mockRepo.findResponderInBranch.mockResolvedValue(null);

      await expect(
        service.updateEmail('new@example.com', 'resp-id', 'cc-id', 'actor-id'),
      ).rejects.toThrow(NotFoundException);
    });

    it('updateEmail() triggers activation email', async () => {
      mockRepo.findResponderInBranch.mockResolvedValue('resp-id');
      mockRepo.updateEmail.mockResolvedValue('old@example.com');

      await service.updateEmail(
        'new@example.com',
        'resp-id',
        'cc-id',
        'actor-id',
      );

      expect(mockAuth.createActivationToken).toHaveBeenCalledWith(
        'resp-id',
        'new@example.com',
      );
    });
  });
});
