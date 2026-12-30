import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  AddTagsToResourceCommand,
  CreateDocumentCommand,
  DeleteDocumentCommand,
  DescribeDocumentCommand,
  GetDocumentCommand,
  RemoveTagsFromResourceCommand,
  UpdateDocumentCommand,
  UpdateDocumentDefaultVersionCommand,
} from '@aws-sdk/client-ssm';

// go-to-k/cdkd#8052: AWS::SSM::Document through the SSM API, as
// CloudFormation's handler calls it, so a Command document whose declared
// Requires AWS drops still takes a Tags / Content update.

const mockSend = vi.fn();

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ssm: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

const warn = vi.fn();
vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { SSMDocumentProvider } from '../../../../src/provisioning/providers/ssm-document-provider.js';
import {
  applyDefaultNameForFallback,
  stackInstanceNameSuffix,
  withStackScope,
} from '../../../../src/provisioning/resource-name.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';
import { isMarkedNotGone } from '../../../../src/provisioning/not-gone.js';
import { createdBeforeFailure } from '../../../../src/provisioning/auxiliary-failure.js';
import { withoutRefusedPrefixes } from '../../../../src/provisioning/resource-name/fallback.js';
import {
  CreatedResourceSink,
  collectCreatedResources,
} from '../../../../src/provisioning/created-resource-sink.js';
import {
  documentContent,
  readContent,
} from '../../../../src/provisioning/providers/ssm-document/shape.js';

const TYPE = 'AWS::SSM::Document';
const CONTENT = {
  schemaVersion: '2.2',
  description: 'd',
  mainSteps: [{ action: 'aws:runShellScript', name: 's', inputs: { runCommand: ['echo v1'] } }],
};
const CONTENT_V2 = {
  ...CONTENT,
  mainSteps: [{ action: 'aws:runShellScript', name: 's', inputs: { runCommand: ['echo v2'] } }],
};
const REQUIRING = {
  DocumentType: 'Command',
  Content: CONTENT,
  Requires: [{ Name: 'dep-doc' }],
  Tags: [{ Key: 'k1', Value: 'v1' }],
};

function failure(name: string, message = 'boom'): Error {
  return Object.assign(new Error(message), { name, $fault: 'client', $metadata: {} });
}

function notFound(): Error {
  return Object.assign(new Error('Document with name x does not exist.'), {
    name: 'InvalidDocument',
  });
}

function sentOf<T>(ctor: new (...args: never[]) => T): T[] {
  return mockSend.mock.calls.map((c) => c[0] as unknown).filter((c): c is T => c instanceof ctor);
}

describe('SSMDocumentProvider', () => {
  let provider: SSMDocumentProvider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    provider = new SSMDocumentProvider();
    provider.statusWait = { pollIntervalMs: 1, timeoutMs: 1_000, sleep: () => Promise.resolve() };
  });

  describe('create', () => {
    it('sends every property, serializing an object Content as JSON, and records the name', async () => {
      mockSend.mockResolvedValueOnce({ DocumentDescription: { Status: 'Active' } });
      const result = await provider.create('Doc', TYPE, {
        Name: 'my-doc',
        DocumentType: 'Command',
        DocumentFormat: 'JSON',
        TargetType: '/AWS::EC2::Instance',
        VersionName: 'vn0',
        Content: CONTENT,
        Requires: [{ Name: 'dep-doc', Version: '1' }],
        Attachments: [{ Key: 'SourceUrl', Values: ['s3://b/p'], Name: 'a' }],
        Tags: [
          { Key: 'k1', Value: 'v1' },
          { Key: 'aws:cdk:path', Value: 'x' },
        ],
        UpdateMethod: 'NewVersion',
      });
      const [create] = sentOf(CreateDocumentCommand);
      expect(create!.input).toEqual({
        Name: 'my-doc',
        Content: JSON.stringify(CONTENT, null, 2),
        DocumentType: 'Command',
        DocumentFormat: 'JSON',
        TargetType: '/AWS::EC2::Instance',
        VersionName: 'vn0',
        Requires: [{ Name: 'dep-doc', Version: '1' }],
        Attachments: [{ Key: 'SourceUrl', Values: ['s3://b/p'], Name: 'a' }],
        Tags: [{ Key: 'k1', Value: 'v1' }],
      });
      expect(result.physicalId).toBe('my-doc');
      // Active on the create response: no poll.
      expect(sentOf(DescribeDocumentCommand)).toHaveLength(0);
    });

    it('passes a string Content through and serializes an object as YAML under DocumentFormat YAML', async () => {
      mockSend.mockResolvedValue({ DocumentDescription: { Status: 'Active' } });
      await provider.create('Doc', TYPE, { Name: 'a-doc', Content: 'schemaVersion: "2.2"' });
      await provider.create('Doc', TYPE, { Name: 'b-doc', Content: CONTENT, DocumentFormat: 'YAML' });
      const [plain, yaml] = sentOf(CreateDocumentCommand);
      expect(plain!.input.Content).toBe('schemaVersion: "2.2"');
      expect(readContent(yaml!.input.Content, 'YAML')).toEqual(CONTENT);
    });

    it('refuses an object Content under TEXT, and a missing Content, before any call', async () => {
      await expect(
        provider.create('Doc', TYPE, { Name: 'a-doc', Content: CONTENT, DocumentFormat: 'TEXT' })
      ).rejects.toThrow(/cannot be serialized as TEXT/);
      await expect(provider.create('Doc', TYPE, { Name: 'a-doc' })).rejects.toThrow(
        /Content is required/
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('generates the same name the Cloud Control route fills when Name is absent', async () => {
      mockSend.mockResolvedValueOnce({ DocumentDescription: { Status: 'Active' } });
      const id = 'abcdef0123456789';
      const scope = { stackName: 'MyStack', stackInstanceId: id, nameGenerations: new Map([['Doc', 1]]) };
      const result = await withStackScope(scope, () => provider.create('Doc', TYPE, { Content: CONTENT }));
      const name = sentOf(CreateDocumentCommand)[0]!.input.Name!;
      expect(name).toBe(`MyStack-Doc-${stackInstanceNameSuffix(id, 'Doc', 1)}`);
      expect(name).toBe(withStackScope(scope, () => applyDefaultNameForFallback('Doc', TYPE, {}))['Name']);
      expect(result.physicalId).toBe(name);
    });

    it.each(['aws-stack', 'AmazonStack', 'amznStack', 'Amazonnstack', 'amznnStack'])(
      'drops a reserved prefix from a generated name (stack %s)',
      async (stackName) => {
        mockSend.mockResolvedValueOnce({ DocumentDescription: { Status: 'Active' } });
        await withStackScope(
          { stackName, stackInstanceId: 'abcdef0123456789', nameGenerations: new Map() },
          () => provider.create('Doc', TYPE, { Content: CONTENT })
        );
        const name = sentOf(CreateDocumentCommand)[0]!.input.Name!;
        expect(name).toMatch(/^[a-zA-Z0-9_\-.]{3,128}$/);
        expect(name.toLowerCase()).not.toMatch(/^(aws-|amazon|amzn)/);
      }
    );

    it('waits for Active, and deletes the document when its version reaches Failed', async () => {
      mockSend
        .mockResolvedValueOnce({ DocumentDescription: { Status: 'Creating', DocumentVersion: '1' } })
        .mockResolvedValueOnce({ Document: { Status: 'Creating' } })
        .mockResolvedValueOnce({ Document: { Status: 'Active' } });
      await provider.create('Doc', TYPE, { Name: 'my-doc', Content: CONTENT });
      const reads = sentOf(DescribeDocumentCommand);
      expect(reads).toHaveLength(2);
      expect(reads[0]!.input).toEqual({ Name: 'my-doc', DocumentVersion: '1' });

      mockSend.mockReset();
      mockSend
        .mockResolvedValueOnce({ DocumentDescription: { Status: 'Creating' } })
        .mockResolvedValueOnce({ Document: { Status: 'Failed', StatusInformation: 'bad step' } })
        .mockResolvedValueOnce({});
      await expect(provider.create('Doc', TYPE, { Name: 'my-doc', Content: CONTENT })).rejects.toThrow(
        /reached status Failed/
      );
      expect(sentOf(DeleteDocumentCommand)[0]!.input).toEqual({ Name: 'my-doc', Force: true });
    });
  });

  describe('update', () => {
    it('applies a Tags change of a document whose Requires AWS dropped (#8052): tag calls only', async () => {
      mockSend.mockResolvedValue({});
      const result = await provider.update(
        'Doc',
        'my-doc',
        TYPE,
        { ...REQUIRING, Tags: [{ Key: 'k2', Value: 'v2' }] },
        REQUIRING
      );
      expect(result).toEqual({
        physicalId: 'my-doc',
        wasReplaced: false,
        leftOutProperties: ['Content'],
      });
      expect(sentOf(RemoveTagsFromResourceCommand)[0]!.input).toEqual({
        ResourceType: 'Document',
        ResourceId: 'my-doc',
        TagKeys: ['k1'],
      });
      expect(sentOf(AddTagsToResourceCommand)[0]!.input).toEqual({
        ResourceType: 'Document',
        ResourceId: 'my-doc',
        Tags: [{ Key: 'k2', Value: 'v2' }],
      });
      expect(sentOf(UpdateDocumentCommand)).toHaveLength(0);
      // Nothing about Requires is sent, whatever the live model holds.
      expect(JSON.stringify(mockSend.mock.calls)).not.toContain('Requires');
    });

    it.each(['Replace', 'NewVersion'])(
      'reads the changed keys the engine names, not a redacted record (UpdateMethod %s, #5112)',
      async (method) => {
        mockSend.mockResolvedValue({});
        // The state record holds the dynamic reference; the desired bag its value.
        const previous = {
          ...REQUIRING,
          UpdateMethod: method,
          Content: '{{resolve:secretsmanager:s:SecretString:doc}}',
        };
        const desired = {
          ...previous,
          Content: JSON.stringify(CONTENT),
          Tags: [{ Key: 'k1', Value: 'v2' }],
        };
        const result = await provider.update('Doc', 'my-doc', TYPE, desired, previous, {
          changedProperties: new Set(['Tags']),
        });
        expect(result.leftOutProperties).toEqual(['Content']);
        expect(sentOf(AddTagsToResourceCommand)[0]!.input.Tags).toEqual([{ Key: 'k1', Value: 'v2' }]);
        expect(sentOf(UpdateDocumentCommand)).toHaveLength(0);

        // Without the engine's set (a direct call), the two bags are compared.
        mockSend.mockReset();
        mockSend.mockResolvedValue({ DocumentDescription: { Status: 'Active' } });
        const direct = provider.update('Doc', 'my-doc', TYPE, desired, previous);
        if (method === 'Replace') await expect(direct).rejects.toThrow(/a change to Content/);
        else expect((await direct).leftOutProperties).toBeUndefined();
      }
    );

    it('sends no tag call when the engine names no Tags change', async () => {
      await provider.update(
        'Doc',
        'my-doc',
        TYPE,
        { ...REQUIRING, Tags: [{ Key: 'k1', Value: '***' }] },
        REQUIRING,
        { changedProperties: new Set() }
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('removes every tag when Tags is removed', async () => {
      mockSend.mockResolvedValue({});
      const { Tags: _dropped, ...withoutTags } = REQUIRING;
      await provider.update('Doc', 'my-doc', TYPE, withoutTags, REQUIRING);
      expect(sentOf(RemoveTagsFromResourceCommand)[0]!.input.TagKeys).toEqual(['k1']);
      expect(sentOf(AddTagsToResourceCommand)).toHaveLength(0);
    });

    it('creates a new version and makes it the default under UpdateMethod NewVersion', async () => {
      const previous = { ...REQUIRING, UpdateMethod: 'NewVersion', VersionName: 'vn0' };
      mockSend
        .mockResolvedValueOnce({
          DocumentDescription: { Status: 'Updating', DocumentVersion: '2', DefaultVersion: '1' },
        })
        .mockResolvedValueOnce({ Document: { Status: 'Active' } })
        .mockResolvedValueOnce({});
      await provider.update(
        'Doc',
        'my-doc',
        TYPE,
        { ...previous, Content: CONTENT_V2, VersionName: 'vn1' },
        previous
      );
      expect(sentOf(UpdateDocumentCommand)[0]!.input).toEqual({
        Name: 'my-doc',
        Content: JSON.stringify(CONTENT_V2, null, 2),
        DocumentVersion: '$LATEST',
        VersionName: 'vn1',
      });
      expect(sentOf(DescribeDocumentCommand)[0]!.input).toEqual({
        Name: 'my-doc',
        DocumentVersion: '2',
      });
      expect(sentOf(UpdateDocumentDefaultVersionCommand)[0]!.input).toEqual({
        Name: 'my-doc',
        DocumentVersion: '2',
      });
    });

    it('warns and sends nothing for a Requires change under NewVersion (no API updates it)', async () => {
      const previous = { ...REQUIRING, UpdateMethod: 'NewVersion' };
      await provider.update(
        'Doc',
        'my-doc',
        TYPE,
        { ...previous, Requires: [{ Name: 'other-doc' }] },
        previous
      );
      expect(mockSend).not.toHaveBeenCalled();
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/Requires changed/);
    });

    it.each(['Content', 'VersionName', 'TargetType', 'DocumentFormat', 'Requires', 'Attachments'])(
      'refuses a %s change under the default UpdateMethod before any call (CloudFormation replaces)',
      async (key) => {
        await expect(
          provider.update('Doc', 'my-doc', TYPE, { ...REQUIRING, [key]: 'changed' }, REQUIRING)
        ).rejects.toThrow(new RegExp(`a change to ${key} replaces the document unless UpdateMethod is NewVersion, so it cannot be updated in place$`));
        expect(mockSend).not.toHaveBeenCalled();
      }
    );

    it('refuses a Name or DocumentType change before any call', async () => {
      await expect(
        provider.update('Doc', 'my-doc', TYPE, { ...REQUIRING, DocumentType: 'Automation' }, REQUIRING)
      ).rejects.toThrow(/a change to DocumentType replaces the document/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses a record from another region before any call', async () => {
      await expect(
        provider.update('Doc', 'my-doc', TYPE, REQUIRING, REQUIRING, { expectedRegion: 'eu-west-1' })
      ).rejects.toThrow(/eu-west-1/);
      expect(sentOf(UpdateDocumentCommand)).toHaveLength(0);
    });
  });

  describe('failure paths', () => {
    it('names the survivor when the failed create cannot delete it either (#2169)', async () => {
      mockSend
        .mockResolvedValueOnce({ DocumentDescription: { Status: 'Creating' } })
        .mockResolvedValueOnce({ Document: { Status: 'Failed' } })
        .mockRejectedValueOnce(failure('AccessDeniedException'));
      const error = await provider
        .create('Doc', TYPE, { Name: 'my-doc', Content: CONTENT })
        .catch((e: unknown) => e);
      expect(createdBeforeFailure(error, 'Doc', TYPE)).toBe('my-doc');
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/delete-document --name my-doc --force/);
    });

    it('keeps polling through a throttled read, and times out on a version that never settles', async () => {
      mockSend
        .mockResolvedValueOnce({ DocumentDescription: { Status: 'Creating' } })
        .mockRejectedValueOnce(failure('ThrottlingException', 'Rate exceeded'))
        .mockResolvedValueOnce({ Document: { Status: 'Active' } });
      await provider.create('Doc', TYPE, { Name: 'my-doc', Content: CONTENT });
      expect(sentOf(DescribeDocumentCommand)).toHaveLength(2);

      mockSend.mockReset();
      provider.statusWait = { pollIntervalMs: 1, timeoutMs: 0, sleep: () => Promise.resolve() };
      mockSend
        .mockResolvedValueOnce({ DocumentDescription: { Status: 'Creating' } })
        .mockResolvedValueOnce({ Document: { Status: 'Creating' } })
        .mockResolvedValueOnce({});
      await expect(provider.create('Doc', TYPE, { Name: 'my-doc', Content: CONTENT })).rejects.toThrow(
        /was still Creating 0s after the create call/
      );
    });

    it('threads the content error as cause on a NewVersion update that cannot serialize Content', async () => {
      const previous = { ...REQUIRING, UpdateMethod: 'NewVersion' };
      const error = (await provider
        .update('Doc', 'my-doc', TYPE, { ...previous, DocumentFormat: 'TEXT' }, previous)
        .catch((e: unknown) => e)) as Error;
      expect(error.message).toMatch(/cannot be serialized as TEXT/);
      expect((error as { cause?: unknown }).cause).toBeInstanceOf(Error);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('wraps an AWS update failure with its cause, naming the class only', async () => {
      const previous = { ...REQUIRING, UpdateMethod: 'NewVersion' };
      const aws = failure('DuplicateDocumentContent', 'has the same metadata and content');
      mockSend.mockRejectedValueOnce(aws);
      const error = (await provider
        .update('Doc', 'my-doc', TYPE, { ...previous, VersionName: 'vn1' }, previous)
        .catch((e: unknown) => e)) as Error;
      expect(error.message).toMatch(/^Failed to update SSM document Doc: /);
      expect((error as { cause?: unknown }).cause).toBe(aws);
    });

    it('waits on $LATEST, and sets no default, when the new version already is the default', async () => {
      const previous = { ...REQUIRING, UpdateMethod: 'NewVersion' };
      mockSend
        .mockResolvedValueOnce({ DocumentDescription: { Status: 'Updating' } })
        .mockResolvedValueOnce({ Document: { Status: 'Active' } });
      await provider.update('Doc', 'my-doc', TYPE, { ...previous, VersionName: 'vn1' }, previous);
      expect(sentOf(DescribeDocumentCommand)[0]!.input.DocumentVersion).toBe('$LATEST');
      expect(sentOf(UpdateDocumentDefaultVersionCommand)).toHaveLength(0);

      mockSend.mockReset();
      mockSend.mockResolvedValueOnce({
        DocumentDescription: { Status: 'Active', DocumentVersion: '2', DefaultVersion: '2' },
      });
      await provider.update('Doc', 'my-doc', TYPE, { ...previous, VersionName: 'vn1' }, previous);
      expect(sentOf(UpdateDocumentDefaultVersionCommand)).toHaveLength(0);
    });

    it('never removes or adds an aws: tag', async () => {
      mockSend.mockResolvedValue({});
      const previous = { ...REQUIRING, Tags: [{ Key: 'aws:cdk:path', Value: 'x' }, { Key: 'k1', Value: 'v1' }] };
      await provider.update(
        'Doc',
        'my-doc',
        TYPE,
        { ...REQUIRING, Tags: [{ Key: 'aws:other', Value: 'y' }] },
        previous
      );
      expect(sentOf(RemoveTagsFromResourceCommand)[0]!.input.TagKeys).toEqual(['k1']);
      expect(sentOf(AddTagsToResourceCommand)).toHaveLength(0);
    });
  });

  describe('a NewVersion update an earlier attempt left unpromoted', () => {
    const previous = { ...REQUIRING, UpdateMethod: 'NewVersion' };
    const desired = { ...previous, VersionName: 'vn1' };
    // What the sent version's DescribeDocument reads: the SHA-256 of the sent Content.
    const SENT = {
      Status: 'Active',
      DocumentVersion: '2',
      DefaultVersion: '1',
      VersionName: 'vn1',
      HashType: 'Sha256',
      Hash: createHash('sha256').update(JSON.stringify(CONTENT, null, 2)).digest('hex'),
    };
    const duplicate = (): Error =>
      failure('DuplicateDocumentContent', 'has the same metadata and content as document version provided in request');

    it('fails at promotion once, then promotes the version the re-run finds as $LATEST', async () => {
      mockSend
        .mockResolvedValueOnce({
          DocumentDescription: { Status: 'Active', DocumentVersion: '2', DefaultVersion: '1' },
        })
        .mockRejectedValueOnce(failure('InternalServerError', 'boom'));
      await expect(provider.update('Doc', 'my-doc', TYPE, desired, previous)).rejects.toThrow(
        /Failed to update SSM document Doc/
      );

      mockSend.mockReset();
      mockSend
        .mockRejectedValueOnce(duplicate())
        .mockResolvedValueOnce({ Document: SENT })
        .mockResolvedValueOnce({});
      await provider.update('Doc', 'my-doc', TYPE, desired, previous);
      expect(sentOf(DescribeDocumentCommand)[0]!.input).toEqual({
        Name: 'my-doc',
        DocumentVersion: '$LATEST',
      });
      expect(sentOf(UpdateDocumentDefaultVersionCommand)[0]!.input).toEqual({
        Name: 'my-doc',
        DocumentVersion: '2',
      });
    });

    it.each([
      ['another content', { Hash: 'f'.repeat(64) }],
      ['another VersionName', { VersionName: 'vn9' }],
      ['another TargetType', { TargetType: '/AWS::Other' }],
      ['another DocumentFormat', { DocumentFormat: 'YAML' }],
    ])('keeps the refusal when $LATEST holds %s than was sent', async (_label, diff) => {
      const sent = { ...desired, TargetType: '/AWS::EC2::Instance', DocumentFormat: 'JSON' };
      mockSend
        .mockRejectedValueOnce(duplicate())
        .mockResolvedValueOnce({ Document: { ...SENT, TargetType: '/AWS::EC2::Instance', ...diff } });
      await expect(provider.update('Doc', 'my-doc', TYPE, sent, previous)).rejects.toThrow(
        /Failed to update SSM document Doc/
      );
      expect(sentOf(UpdateDocumentDefaultVersionCommand)).toHaveLength(0);
    });

    describe('a removal alone (#8952, CloudFormation completes it with the values kept)', () => {
      const all = {
        ...previous,
        VersionName: 'vn1',
        TargetType: '/AWS::EC2::Instance',
        DocumentFormat: 'JSON',
      };
      const live = {
        ...SENT,
        DocumentVersion: '1',
        TargetType: '/AWS::EC2::Instance',
        DocumentFormat: 'JSON',
      };
      const refuse = (document: object = live): void => {
        mockSend.mockRejectedValueOnce(duplicate()).mockResolvedValueOnce({ Document: document });
      };
      const without = (...keys: string[]): Record<string, unknown> =>
        Object.fromEntries(Object.entries(all).filter(([k]) => !keys.includes(k)));

      it.each([
        [['VersionName']],
        [['TargetType']],
        [['DocumentFormat']],
        [['VersionName', 'TargetType', 'DocumentFormat']],
      ])('completes the removal of %s and says the live document keeps it', async (keys) => {
        refuse();
        const result = await provider.update('Doc', 'my-doc', TYPE, without(...keys), all);
        expect(result).toEqual({ physicalId: 'my-doc', wasReplaced: false });
        expect(sentOf(UpdateDocumentDefaultVersionCommand)).toHaveLength(0);
        const said = warn.mock.calls.flat().join('\n');
        expect(said).toMatch(/the removal of .* changed nothing/);
        for (const key of keys) expect(said).toContain(key);
      });

      it.each([
        ['a legacy Sha1 hash', { HashType: 'Sha1', Hash: 'a'.repeat(40) }],
        ['no hash', { HashType: undefined, Hash: undefined }],
      ])('completes the removal when AWS gives %s', async (_label, hash) => {
        refuse({ ...live, ...hash });
        const result = await provider.update('Doc', 'my-doc', TYPE, without('VersionName'), all);
        expect(result).toEqual({ physicalId: 'my-doc', wasReplaced: false });
      });

      it('completes the removal on a document with attachments', async () => {
        refuse({ ...live, AttachmentsInformation: [{ Name: 'k' }] });
        const result = await provider.update('Doc', 'my-doc', TYPE, without('VersionName'), all);
        expect(result).toEqual({ physicalId: 'my-doc', wasReplaced: false });
      });

      it('keeps the refusal when the default version failed', async () => {
        refuse({ ...live, Status: 'Failed' });
        await expect(
          provider.update('Doc', 'my-doc', TYPE, without('VersionName'), all)
        ).rejects.toThrow(/Failed to update SSM document Doc/);
      });

      it('takes the new version when AWS makes one', async () => {
        mockSend.mockResolvedValueOnce({
          DocumentDescription: { Status: 'Active', DocumentVersion: '2', DefaultVersion: '1' },
        });
        await provider.update('Doc', 'my-doc', TYPE, without('DocumentFormat'), all);
        expect(sentOf(UpdateDocumentDefaultVersionCommand)[0]!.input.DocumentVersion).toBe('2');
        expect(warn).not.toHaveBeenCalled();
      });

      it('still applies the tags of the same update', async () => {
        mockSend.mockResolvedValueOnce({});
        refuse();
        await provider.update(
          'Doc',
          'my-doc',
          TYPE,
          { ...without('VersionName'), Tags: [...REQUIRING.Tags, { Key: 'k9', Value: 'v9' }] },
          all
        );
        expect(sentOf(AddTagsToResourceCommand)[0]!.input.Tags).toEqual([{ Key: 'k9', Value: 'v9' }]);
      });

      it('completes the rollback of such a removal: the live document already holds the value', async () => {
        refuse();
        await provider.update('Doc', 'my-doc', TYPE, all, without('VersionName', 'TargetType'));
        expect(sentOf(UpdateDocumentDefaultVersionCommand)).toHaveLength(0);
        expect(warn).not.toHaveBeenCalled();
      });

      it('completes the rollback of one removal after an earlier one kept its value', async () => {
        refuse();
        await provider.update('Doc', 'my-doc', TYPE, without('VersionName'), without('VersionName', 'TargetType'));
        expect(warn).not.toHaveBeenCalled();
      });

      it('keeps the refusal when the live document lacks a value the change did not touch', async () => {
        refuse({ ...live, VersionName: 'changed-outside' });
        await expect(
          provider.update('Doc', 'my-doc', TYPE, without('TargetType'), all)
        ).rejects.toThrow(/Failed to update SSM document Doc/);
        expect(warn).not.toHaveBeenCalled();
      });

      it('completes the rollback of a removal made together with the switch to NewVersion', async () => {
        const before = { ...all, UpdateMethod: 'Replace' };
        const rollback = { replayingState: true };
        mockSend.mockResolvedValueOnce({});
        refuse();
        await provider.update('Doc', 'my-doc', TYPE, before, { ...without('VersionName'), Tags: [] }, rollback);
        expect(sentOf(UpdateDocumentDefaultVersionCommand)).toHaveLength(0);
        expect(sentOf(AddTagsToResourceCommand)).toHaveLength(1);

        mockSend.mockReset();
        refuse({ ...live, VersionName: 'other' });
        await expect(
          provider.update('Doc', 'my-doc', TYPE, before, without('VersionName'), rollback)
        ).rejects.toThrow(/Failed to update SSM document Doc/);
      });

      const attachments = [{ Key: 'SourceUrl', Values: ['s3://b/k'] }];
      it.each<[string, Record<string, unknown>, Record<string, unknown>, object]>([
        ['a changed value sits beside the removal', { ...without('TargetType'), VersionName: 'vn2' }, all, live],
        ['Attachments is what was removed', all, { ...all, Attachments: attachments }, live],
        ['the format sent is not the live one', { ...all, DocumentFormat: 'YAML', Content: JSON.stringify(CONTENT, null, 2) }, { ...all, Content: JSON.stringify(CONTENT, null, 2) }, { ...live, DocumentFormat: 'JSON' }],
        ['the live content is not the sent one', without('VersionName'), all, { ...live, Hash: 'f'.repeat(64) }],
        ['$LATEST is not the default', without('VersionName'), all, { ...live, DocumentVersion: '2' }],
      ])('keeps the refusal when %s', async (_label, desired, before, document) => {
        refuse(document);
        await expect(provider.update('Doc', 'my-doc', TYPE, desired, before)).rejects.toThrow(
          /Failed to update SSM document Doc/
        );
        expect(sentOf(UpdateDocumentDefaultVersionCommand)).toHaveLength(0);
      });
    });

    describe('the revert of a Content update AWS refused (#9683)', () => {
      // No VersionName: a named version is found by its name instead.
      const attempted = { ...previous, Content: { ...CONTENT, description: 'refused' } };
      const live = { ...SENT, DocumentVersion: '1', VersionName: undefined };
      const attachments = [{ Key: 'SourceUrl', Values: ['s3://b/k'] }];
      const attached = { AttachmentsInformation: [{ Name: 'k' }] };
      const refuse = (document: object = live): void => {
        mockSend.mockRejectedValueOnce(duplicate()).mockResolvedValueOnce({ Document: document });
      };

      it.each<[string, Record<string, unknown>, Record<string, unknown>, object]>([
        ['Content alone', previous, attempted, live],
        ['Content and an added VersionName', previous, { ...attempted, VersionName: 'vn2' }, live],
        [
          'Content and an added DocumentFormat, live at the default one',
          previous,
          { ...attempted, DocumentFormat: 'YAML' },
          { ...live, DocumentFormat: 'JSON' },
        ],
        [
          'Content of a document with attachments',
          { ...previous, Attachments: attachments },
          { ...attempted, Attachments: attachments },
          { ...live, ...attached },
        ],
      ])('completes when the default version still has what is restored: %s', async (_label, restored, before, document) => {
        refuse(document);
        const result = await provider.update('Doc', 'my-doc', TYPE, restored, before);
        expect(result).toEqual({ physicalId: 'my-doc', wasReplaced: false });
        expect(sentOf(UpdateDocumentDefaultVersionCommand)).toHaveLength(0);
        expect(warn).not.toHaveBeenCalled();
      });

      it.each([
        ['the recorded name', 'vn1'],
        ['a name set outside cdkd', 'vn9'],
      ])('says the live document keeps %s that the same change removed', async (_label, name) => {
        refuse({ ...live, VersionName: name });
        await provider.update('Doc', 'my-doc', TYPE, previous, { ...attempted, VersionName: 'vn1' });
        expect(warn.mock.calls.flat().join('\n')).toMatch(/the removal of VersionName changed nothing/);
      });

      it.each<[string, Record<string, unknown>, Record<string, unknown>, object]>([
        ['AWS gives no hash', previous, attempted, { ...live, HashType: undefined, Hash: undefined }],
        ['AWS gives a legacy Sha1 hash', previous, attempted, { ...live, HashType: 'Sha1', Hash: 'a'.repeat(40) }],
        ['the live content is not the restored one', previous, attempted, { ...live, Hash: 'f'.repeat(64) }],
        ['Attachments changed too', previous, { ...attempted, Attachments: attachments }, live],
        ['only the live version has attachments', previous, attempted, { ...live, ...attached }],
        [
          'only the template has attachments',
          { ...previous, Attachments: attachments },
          { ...attempted, Attachments: attachments },
          live,
        ],
        ['the default version failed', previous, attempted, { ...live, Status: 'Failed' }],
        ['the default version is still updating', previous, attempted, { ...live, Status: 'Updating' }],
        ['the default version is being deleted', previous, attempted, { ...live, Status: 'Deleting' }],
      ])('keeps the refusal when %s', async (_label, restored, before, document) => {
        refuse(document);
        await expect(provider.update('Doc', 'my-doc', TYPE, restored, before)).rejects.toThrow(
          /Failed to update SSM document Doc/
        );
        expect(sentOf(UpdateDocumentDefaultVersionCommand)).toHaveLength(0);
      });
    });

    it('keeps the refusal when $LATEST is already the default (CloudFormation fails it too)', async () => {
      mockSend
        .mockRejectedValueOnce(duplicate())
        .mockResolvedValueOnce({ Document: { Status: 'Active', DocumentVersion: '1', DefaultVersion: '1' } });
      await expect(provider.update('Doc', 'my-doc', TYPE, desired, previous)).rejects.toThrow(
        /Failed to update SSM document Doc/
      );
      expect(sentOf(UpdateDocumentDefaultVersionCommand)).toHaveLength(0);
    });
  });

  describe('the created-resource report', () => {
    it('reports the document once CreateDocument returns, and retracts it when the failed create deleted it', async () => {
      const ok = new CreatedResourceSink('Doc', TYPE);
      mockSend.mockResolvedValueOnce({ DocumentDescription: { Status: 'Active' } });
      await collectCreatedResources(ok, () => provider.create('Doc', TYPE, { Name: 'my-doc', Content: CONTENT }));
      expect(ok.report).toEqual({ physicalId: 'my-doc' });

      mockSend.mockReset();
      const failed = new CreatedResourceSink('Doc', TYPE);
      mockSend
        .mockResolvedValueOnce({ DocumentDescription: { Status: 'Creating' } })
        .mockResolvedValueOnce({ Document: { Status: 'Failed' } })
        .mockResolvedValueOnce({});
      await collectCreatedResources(failed, () =>
        provider.create('Doc', TYPE, { Name: 'my-doc', Content: CONTENT })
      ).catch(() => undefined);
      expect(failed.report).toBeUndefined();
    });
  });

  describe('readResourceAbsence', () => {
    it('reads InvalidDocument as absent, its own name as present, and skips an unaddressable id', async () => {
      const ctx = { expectedRegion: 'us-east-1' };
      mockSend.mockRejectedValueOnce(notFound());
      expect(await provider.readResourceAbsence('my-doc', TYPE, ctx)).toBe(true);
      mockSend.mockResolvedValueOnce({ Document: { Name: 'my-doc' } });
      expect(await provider.readResourceAbsence('my-doc', TYPE, ctx)).toBe(false);
      expect(await provider.readResourceAbsence('arn:aws:ssm:x', TYPE, ctx)).toBeUndefined();
      expect(await provider.readResourceAbsence('my-doc', 'AWS::SSM::Parameter', ctx)).toBeUndefined();
      // Another region than the client's is never read as absent.
      expect(
        await provider.readResourceAbsence('my-doc', TYPE, { expectedRegion: 'eu-west-1' })
      ).toBeUndefined();
    });
  });

  describe('delete', () => {
    it('deletes with Force, as CloudFormation does', async () => {
      mockSend.mockResolvedValueOnce({});
      await provider.delete('Doc', 'my-doc', TYPE);
      expect(sentOf(DeleteDocumentCommand)[0]!.input).toEqual({ Name: 'my-doc', Force: true });
    });

    it('refuses a not-found from a client in another region than the record', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      await expect(
        provider.delete('Doc', 'my-doc', TYPE, undefined, { expectedRegion: 'us-east-1', region: 'us-east-1' } as never)
      ).resolves.toBeUndefined();
      // The pre-delete check refuses before any call.
      await expect(
        provider.delete('Doc', 'my-doc', TYPE, undefined, { expectedRegion: 'eu-west-1' } as never)
      ).rejects.toThrow(/eu-west-1/);
    });

    it('treats InvalidDocument as already gone, and marks any other failure not gone', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      await expect(provider.delete('Doc', 'my-doc', TYPE)).resolves.toBeUndefined();
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('in use'), { name: 'AssociatedInstances' })
      );
      const failure = await provider.delete('Doc', 'my-doc', TYPE).catch((e: unknown) => e);
      expect(isMarkedNotGone(failure)).toBe(true);
    });
  });

  describe('readCurrentState', () => {
    it('reads the default version in CloudFormation shape, with the Requires AWS kept', async () => {
      mockSend
        .mockResolvedValueOnce({
          Document: {
            Name: 'my-doc',
            DocumentType: 'Command',
            DocumentFormat: 'JSON',
            TargetType: '/AWS::EC2::Instance',
            VersionName: 'vn0',
            DocumentVersion: '1',
            Requires: [],
            Tags: [
              { Key: 'k1', Value: 'v1' },
              { Key: 'aws:cdk:path', Value: 'x' },
            ],
          },
        })
        .mockResolvedValueOnce({ Content: JSON.stringify(CONTENT), DocumentFormat: 'JSON' });
      expect(await provider.readCurrentState('my-doc', 'Doc', TYPE)).toEqual({
        Name: 'my-doc',
        DocumentType: 'Command',
        DocumentFormat: 'JSON',
        TargetType: '/AWS::EC2::Instance',
        VersionName: 'vn0',
        Content: CONTENT,
        Requires: [],
        Tags: [{ Key: 'k1', Value: 'v1' }],
      });
      expect(sentOf(GetDocumentCommand)[0]!.input).toEqual({ Name: 'my-doc', DocumentVersion: '1' });
      expect(provider.getDriftUnknownPaths(TYPE)).toEqual(['Attachments', 'UpdateMethod']);
    });

    it('reports a missing document as not found', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      expect(await provider.readCurrentState('my-doc', 'Doc', TYPE)).toBe(RESOURCE_NOT_FOUND);
    });
  });

  describe('import', () => {
    it('adopts an owned document by name, never an AWS-owned one', async () => {
      mockSend.mockResolvedValueOnce({ Document: { Name: 'my-doc', Owner: '123456789012' } });
      expect(
        await provider.import({
          logicalId: 'Doc',
          resourceType: TYPE,
          stackName: 'S',
          region: 'us-east-1',
          properties: { Name: 'my-doc' },
        })
      ).toEqual({ physicalId: 'my-doc', attributes: {} });
      mockSend.mockResolvedValueOnce({ Document: { Name: 'AWS-RunShellScript', Owner: 'Amazon' } });
      expect(
        await provider.import({
          logicalId: 'Doc',
          resourceType: TYPE,
          stackName: 'S',
          region: 'us-east-1',
          properties: { Name: 'AWS-RunShellScript' },
        })
      ).toBeNull();
    });
  });
});

describe('withoutRefusedPrefixes', () => {
  it('strips until no refused prefix is left, and refuses an empty prefix', () => {
    expect(withoutRefusedPrefixes('Amazonnx', ['aws-', 'amazon', 'amzn'])).toBe('Amazox');
    expect(withoutRefusedPrefixes('plain', ['aws-'])).toBe('plain');
    expect(() => withoutRefusedPrefixes('x', ['aws-', ''])).toThrow(/empty prefix/);
  });
});

describe('ssm-document shape helpers', () => {
  it('round-trips JSON and YAML content, and keeps TEXT or unparseable content a string', () => {
    expect(readContent(documentContent(CONTENT, undefined), 'JSON')).toEqual(CONTENT);
    expect(readContent(documentContent(CONTENT, 'YAML'), 'YAML')).toEqual(CONTENT);
    expect(readContent('plain text', 'TEXT')).toBe('plain text');
    expect(readContent('{not json', 'JSON')).toBe('{not json');
  });
});
