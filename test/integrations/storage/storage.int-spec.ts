import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { ClipsService } from '../../../src/modules/storage/clips.service';
import { ClipsRepository } from '../../../src/modules/storage/clips.repository';
import { S3Service } from '../../../src/modules/storage/s3.service';
// Shared mocks. Names must start with `mock` so they can be referenced
// inside the hoisted jest.mock() factories below. They are only read lazily
// (when S3Client is constructed / getSignedUrl is called), so there is no
// temporal-dead-zone problem.
const mockSend = jest.fn<(command: unknown) => Promise<unknown>>();
const mockGetSignedUrl = jest.fn<(...args: unknown[]) => Promise<string>>();

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (...args: unknown[]) => mockGetSignedUrl(...args),
}));

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: mockSend })),
  PutObjectCommand: jest.fn(),
  GetObjectCommand: jest.fn(),
  CreateMultipartUploadCommand: jest.fn(),
  UploadPartCommand: jest.fn(),
  CompleteMultipartUploadCommand: jest.fn(),
  AbortMultipartUploadCommand: jest.fn(),
  DeleteObjectCommand: jest.fn(),
}));

describe('ClipsService', () => {
  let service: ClipsService;
  // Typed as properties (not class methods) to avoid unbound-method lint errors.
  let mockRepo: {
    countClips: jest.Mock<ClipsRepository['countClips']>;
    findClips: jest.Mock<ClipsRepository['findClips']>;
  };
  let mockS3Service: {
    generatePresignedDownloadUrl: jest.Mock<
      S3Service['generatePresignedDownloadUrl']
    >;
  };
  let mockConfig: { getOrThrow: jest.Mock<(key: string) => string> };

  beforeEach(() => {
    jest.clearAllMocks();

    mockRepo = {
      countClips: jest.fn<ClipsRepository['countClips']>(),
      findClips: jest.fn<ClipsRepository['findClips']>(),
    };

    mockS3Service = {
      generatePresignedDownloadUrl:
        jest.fn<S3Service['generatePresignedDownloadUrl']>(),
    };

    mockConfig = {
      getOrThrow: jest
        .fn<(key: string) => string>()
        .mockReturnValue('mock-bucket'),
    };

    service = new ClipsService(
      mockRepo as unknown as ClipsRepository,
      mockS3Service as unknown as S3Service,
      mockConfig as unknown as ConfigService,
    );
  });

  describe('countClips', () => {
    test('should delegate to repository', async () => {
      mockRepo.countClips.mockResolvedValue({
        total_clips: 5,
        total_incidents: 2,
      });

      const result = await service.countClips('driver-123');

      expect(mockRepo.countClips).toHaveBeenCalledWith('driver-123');
      expect(result).toEqual({ total_clips: 5, total_incidents: 2 });
    });
  });

  describe('findClips', () => {
    test('should return clips enriched with presigned download URLs', async () => {
      mockRepo.findClips.mockResolvedValue({
        items: [
          {
            incident_id: 'inc-1',
            captured_at: '2026-12-05T10:00:00.000Z',
            trigger_source: 'EDGE_AI',
            threat_type: 'COLLISION',
            severity: 'SERIOUS',
            incident_status: 'RESOLVED',
            clips: [
              {
                key: 'clips/video1.mp4',
                view: 'front',
                type: 'video',
                content_type: 'video/mp4',
                size_bytes: 1000,
              },
            ],
          },
        ],
        nextCursor: 'cursor-123',
      });

      mockS3Service.generatePresignedDownloadUrl.mockResolvedValue(
        'https://url-for-video1',
      );

      const result = await service.findClips('driver-123', { limit: 10 });

      expect(mockRepo.findClips).toHaveBeenCalledWith('driver-123', {
        limit: 10,
      });
      expect(mockS3Service.generatePresignedDownloadUrl).toHaveBeenCalledWith(
        'mock-bucket',
        'clips/video1.mp4',
      );
      expect(result.items[0].clips[0].url).toBe('https://url-for-video1');
    });
  });
});

describe('S3Service', () => {
  let service: S3Service;

  beforeEach(() => {
    jest.clearAllMocks();

    const mockConfig = {
      getOrThrow: jest
        .fn<(key: string) => string>()
        .mockImplementation((key) => `mock-${key}`),
    } as unknown as ConfigService;

    service = new S3Service(mockConfig);
  });

  test('generatePresignedUploadUrl should call getSignedUrl', async () => {
    mockGetSignedUrl.mockResolvedValue('https://presigned-url.com');

    const url = await service.generatePresignedUploadUrl(
      'bucket',
      'key',
      'image/jpeg',
      1000,
    );

    expect(url).toBe('https://presigned-url.com');
    expect(mockGetSignedUrl).toHaveBeenCalled();
  });

  test('createMultipartUpload should return UploadId', async () => {
    mockSend.mockResolvedValue({ UploadId: 'new-upload-id' });

    const uploadId = await service.createMultipartUpload(
      'bucket',
      'key',
      'video/mp4',
    );

    expect(uploadId).toBe('new-upload-id');
    expect(mockSend).toHaveBeenCalled();
  });

  test('createMultipartUpload should throw if UploadId is missing', async () => {
    mockSend.mockResolvedValue({});

    await expect(
      service.createMultipartUpload('bucket', 'key', 'video/mp4'),
    ).rejects.toThrow('Failed to initiate multipart upload');
  });

  test('generatePresignedPartUrls should map over part numbers', async () => {
    mockGetSignedUrl.mockResolvedValue('https://presigned-url.com');

    const urls = await service.generatePresignedPartUrls(
      'bucket',
      'key',
      'upload-id',
      [1, 2],
    );

    expect(urls).toHaveLength(2);
    expect(mockGetSignedUrl).toHaveBeenCalledTimes(2);
  });
});
