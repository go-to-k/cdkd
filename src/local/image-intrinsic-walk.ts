export interface ImageIntrinsicVisitor {
  ref?(name: string): void;
  getAtt?(logicalId: string, attr: string): void;
  placeholder?(key: string): void;
}

function staticIndex(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) return Number.parseInt(raw, 10);
  return undefined;
}

/** Must mirror cdk-local's image resolver: over-asking for state refuses a run. */
export function walkImageIntrinsic(node: unknown, visit: ImageIntrinsicVisitor): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkImageIntrinsic(item, visit);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (Object.keys(obj).length !== 1) return;
  if (typeof obj['Ref'] === 'string') {
    visit.ref?.(obj['Ref']);
    return;
  }
  if ('Fn::GetAtt' in obj) {
    const arg = obj['Fn::GetAtt'];
    if (Array.isArray(arg) && typeof arg[0] === 'string' && typeof arg[1] === 'string') {
      visit.getAtt?.(arg[0], arg[1]);
    } else if (typeof arg === 'string') {
      const dot = arg.indexOf('.');
      if (dot > 0) visit.getAtt?.(arg.slice(0, dot), arg.slice(dot + 1));
    }
    return;
  }
  if ('Fn::Select' in obj) {
    const arg = obj['Fn::Select'];
    if (Array.isArray(arg) && arg.length === 2 && Array.isArray(arg[1])) {
      const index = staticIndex(arg[0]);
      if (index !== undefined) {
        if (index >= 0 && index < arg[1].length) walkImageIntrinsic(arg[1][index], visit);
        return;
      }
    }
    walkImageIntrinsic(arg, visit);
    return;
  }
  if ('Fn::Sub' in obj) {
    const arg = obj['Fn::Sub'];
    const body = typeof arg === 'string' ? arg : Array.isArray(arg) ? arg[0] : undefined;
    if (typeof body === 'string') {
      for (const m of body.matchAll(/\$\{([^}!][^}]*)\}/g)) {
        const key = m[1]!;
        visit.placeholder?.(key);
      }
    }
    return;
  }
  for (const value of Object.values(obj)) walkImageIntrinsic(value, visit);
}

export type ImageConsumer = 'run-task' | 'invoke-agentcore';

export function isMultiKeyImage(image: unknown): boolean {
  return (
    !!image && typeof image === 'object' && !Array.isArray(image) && Object.keys(image).length > 1
  );
}

export function isRecognizedImage(image: unknown): boolean {
  if (image === undefined) return true;
  if (typeof image === 'string') return !image.includes('${');
  if (!image || typeof image !== 'object' || Array.isArray(image)) return false;
  const keys = Object.keys(image);
  return keys.length === 1 && ['Fn::GetAtt', 'Fn::Join', 'Fn::Sub'].includes(keys[0]!);
}

export function imageIntrinsicRoot(
  image: unknown,
  consumer: ImageConsumer
): Record<string, unknown> | undefined {
  if (!image || typeof image !== 'object' || Array.isArray(image)) return undefined;
  const obj = image as Record<string, unknown>;
  if ('Fn::Join' in obj) return obj;
  if ('Fn::GetAtt' in obj) return consumer === 'run-task' ? obj : undefined;
  const sub = obj['Fn::Sub'];
  const template = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
  return typeof template === 'string' && template.length > 0 ? obj : undefined;
}

export function holdsRepositoryObjectRef(
  node: unknown,
  resources: Record<string, { Type?: string }>
): boolean {
  const isRepo = (lid: unknown) =>
    typeof lid === 'string' && resources[lid]?.Type === 'AWS::ECR::Repository';
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((n) => holdsRepositoryObjectRef(n, resources));
  const o = node as Record<string, unknown>;
  if (typeof o['Ref'] === 'string') return isRepo(o['Ref']);
  const getAtt = o['Fn::GetAtt'];
  if (getAtt !== undefined) {
    return isRepo(
      Array.isArray(getAtt)
        ? getAtt[0]
        : typeof getAtt === 'string'
          ? getAtt.split('.')[0]
          : undefined
    );
  }
  return Object.values(o).some((v) => holdsRepositoryObjectRef(v, resources));
}

/**
 * Deliberate over-approximation: a missing account breaks a value, while an extra STS call only
 * costs time.
 */
export function mentionsAccountId(node: unknown): boolean {
  if (typeof node === 'string') return node.includes('${AWS::AccountId}');
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(mentionsAccountId);
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'Ref' && value === 'AWS::AccountId') return true;
    if (mentionsAccountId(value)) return true;
  }
  return false;
}
