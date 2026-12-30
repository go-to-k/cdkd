import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const region = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('@aws-sdk/client-codebuild', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-codebuild')>();
  return {
    ...actual,
    CodeBuildClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve(region.value) },
    })),
  };
});

import { BatchGetProjectsCommand, CreateProjectCommand } from '@aws-sdk/client-codebuild';
import { CodeBuildProvider } from '../../../../src/provisioning/providers/codebuild-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';

const TYPE = 'AWS::CodeBuild::Project';
const project = {
  name: 'p1',
  arn: 'arn:aws:codebuild:us-east-1:123456789012:project/p1',
  created: new Date('2026-01-02T03:04:05.678Z'),
};

function sentNames(): string[] {
  return mockSend.mock.calls.map(([command]) => (command as object).constructor.name);
}

describe('CodeBuild project copy identity (#9741)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    region.value = 'us-east-1';
  });

  it('create returns the creation time CreateProject answered, with no added call', async () => {
    mockSend.mockResolvedValue({ project });
    const result = await new CodeBuildProvider().create('P', TYPE, {
      Name: 'p1',
      Source: { Type: 'NO_SOURCE', BuildSpec: 'version: 0.2' },
      Environment: {
        Type: 'LINUX_CONTAINER',
        ComputeType: 'BUILD_GENERAL1_SMALL',
        Image: 'aws/codebuild/standard:7.0',
      },
      ServiceRole: 'arn:aws:iam::123456789012:role/r',
      Artifacts: { Type: 'NO_ARTIFACTS' },
    });
    expect(result.copyIdentity).toBe('2026-01-02T03:04:05Z');
    expect(result.attributes).toEqual({ Arn: project.arn });
    expect(sentNames()).toEqual([CreateProjectCommand.name]);
  });

  it('recreatedCopyIdentity reads the same value back', async () => {
    mockSend.mockResolvedValueOnce({ projects: [project] });
    const live = await new CodeBuildProvider().recreatedCopyIdentity('p1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe('2026-01-02T03:04:05Z');
    expect(sentNames()).toEqual([BatchGetProjectsCommand.name]);
  });

  it('recreatedCopyIdentity answers not-found when AWS lists the project as not found', async () => {
    mockSend.mockResolvedValueOnce({ projects: [], projectsNotFound: ['p1'] });
    const live = await new CodeBuildProvider().recreatedCopyIdentity('p1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe(RESOURCE_NOT_FOUND);
  });

  it('recreatedCopyIdentity cannot tell through a client in another region', async () => {
    region.value = 'eu-west-1';
    const live = await new CodeBuildProvider().recreatedCopyIdentity('p1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
