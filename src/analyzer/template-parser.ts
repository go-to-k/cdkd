import { subTarget } from '../utils/sub-target.js';
import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import { getLogger } from '../utils/logger.js';
import { displaySafe } from '../utils/display-safe.js';
import { splitGetAttStringForm } from '../deployment/secret-redaction.js';

export class TemplateParser {
  private logger = getLogger().child('TemplateParser');

  getResourceIds(template: CloudFormationTemplate): string[] {
    return Object.keys(template.Resources);
  }

  getResource(template: CloudFormationTemplate, logicalId: string): TemplateResource | undefined {
    // hasOwn: logicalId can be template-controlled (e.g. `constructor`).
    return Object.hasOwn(template.Resources, logicalId) ? template.Resources[logicalId] : undefined;
  }

  extractDependencies(resource: TemplateResource): Set<string> {
    const dependencies = new Set<string>();

    if (resource.DependsOn) {
      const dependsOn = Array.isArray(resource.DependsOn)
        ? resource.DependsOn
        : [resource.DependsOn];

      dependsOn.forEach((dep) => {
        if (typeof dep === 'string') {
          dependencies.add(dep);
        }
      });
    }

    if (resource.Properties) {
      this.extractRefsFromValue(resource.Properties, dependencies);
    }

    if (resource.Metadata) {
      this.extractRefsFromValue(resource.Metadata, dependencies);
    }

    return dependencies;
  }

  resourceDependencies(template: CloudFormationTemplate, resource: TemplateResource): string[] {
    return [...this.extractDependencies(resource)].filter((id) =>
      Object.hasOwn(template.Resources, id)
    );
  }

  /** Excludes DependsOn: it is ordering only and carries no value to propagate. */
  extractReferences(value: unknown): Set<string> {
    const references = new Set<string>();
    this.extractRefsFromValue(value, references);
    return references;
  }

  private extractRefsFromValue(value: unknown, dependencies: Set<string>): void {
    if (value === null || value === undefined) {
      return;
    }

    if (typeof value !== 'object') {
      return;
    }

    if (Array.isArray(value)) {
      value.forEach((item) => this.extractRefsFromValue(item, dependencies));
      return;
    }

    const obj = value as Record<string, unknown>;

    if ('Ref' in obj && typeof obj['Ref'] === 'string') {
      if (!obj['Ref'].startsWith('AWS::')) {
        dependencies.add(obj['Ref']);
      }
      return;
    }

    if ('Fn::GetAtt' in obj) {
      const getAtt = obj['Fn::GetAtt'];
      if (Array.isArray(getAtt) && getAtt.length >= 1 && typeof getAtt[0] === 'string') {
        dependencies.add(getAtt[0]);
        this.extractRefsFromValue(getAtt[1], dependencies);
      } else if (typeof getAtt === 'string') {
        const split = splitGetAttStringForm(getAtt);
        if (split !== undefined) dependencies.add(split.logicalId);
      }
      return;
    }

    if ('Fn::Sub' in obj) {
      const subValue = obj['Fn::Sub'];
      let body: string | undefined;
      let mapKeys: Set<string> | undefined;
      if (typeof subValue === 'string') {
        body = subValue;
      } else if (
        Array.isArray(subValue) &&
        subValue.length >= 1 &&
        typeof subValue[0] === 'string'
      ) {
        body = subValue[0];
        const variables: unknown = subValue[1];
        if (variables && typeof variables === 'object' && !Array.isArray(variables)) {
          const varMap = variables as Record<string, unknown>;
          mapKeys = new Set(Object.keys(varMap));
          Object.values(varMap).forEach((v) => this.extractRefsFromValue(v, dependencies));
        }
      }
      if (body !== undefined) {
        for (const match of body.matchAll(/\$\{(!)?([^}]+)\}/g)) {
          const isEscaped = match[1] === '!';
          if (isEscaped) continue;
          const placeholder = match[2];
          if (!placeholder) continue;
          const name = subTarget(placeholder, mapKeys);
          if (!name) continue;
          if (name.startsWith('AWS::')) continue;
          dependencies.add(name);
        }
      }
      return;
    }

    if ('Fn::Join' in obj) {
      const joinValue = obj['Fn::Join'];
      if (Array.isArray(joinValue) && joinValue.length >= 2) {
        this.extractRefsFromValue(joinValue[1], dependencies);
      }
      return;
    }
    if ('Fn::Select' in obj) {
      const selectValue = obj['Fn::Select'];
      if (Array.isArray(selectValue) && selectValue.length >= 2) {
        this.extractRefsFromValue(selectValue[0], dependencies);
        this.extractRefsFromValue(selectValue[1], dependencies);
      }
      return;
    }
    if ('Fn::Split' in obj) {
      const splitValue = obj['Fn::Split'];
      if (Array.isArray(splitValue) && splitValue.length >= 2) {
        this.extractRefsFromValue(splitValue[1], dependencies);
      }
      return;
    }

    Object.values(obj).forEach((v) => this.extractRefsFromValue(v, dependencies));
  }

  hasProperty(resource: TemplateResource, propertyPath: string): boolean {
    if (!resource.Properties) {
      return false;
    }

    const parts = propertyPath.split('.');
    let current: unknown = resource.Properties;

    for (const part of parts) {
      if (typeof current !== 'object' || current === null) {
        return false;
      }

      const obj = current as Record<string, unknown>;
      // hasOwn, not `in`: the template-controlled segment must not reach Object.prototype.
      if (!Object.hasOwn(obj, part)) {
        return false;
      }

      current = obj[part];
    }

    return true;
  }

  getProperty(resource: TemplateResource, propertyPath: string): unknown {
    if (!resource.Properties) {
      return undefined;
    }

    const parts = propertyPath.split('.');
    let current: unknown = resource.Properties;

    for (const part of parts) {
      if (typeof current !== 'object' || current === null) {
        return undefined;
      }

      const obj = current as Record<string, unknown>;
      // hasOwn, not `in`: the template-controlled segment must not reach Object.prototype.
      if (!Object.hasOwn(obj, part)) {
        return undefined;
      }

      current = obj[part];
    }

    return current;
  }

  validateTemplate(template: unknown): template is CloudFormationTemplate {
    if (typeof template !== 'object' || template === null) {
      this.logger.error('Template is not an object');
      return false;
    }

    const t = template as Record<string, unknown>;

    if (!('Resources' in t)) {
      this.logger.error('Template missing Resources section');
      return false;
    }

    if (typeof t['Resources'] !== 'object' || t['Resources'] === null) {
      this.logger.error('Template Resources is not an object');
      return false;
    }

    const resources = t['Resources'] as Record<string, unknown>;

    for (const [logicalId, resource] of Object.entries(resources)) {
      if (typeof resource !== 'object' || resource === null) {
        this.logger.error(`Resource ${displaySafe(logicalId)} is not an object`);
        return false;
      }

      const r = resource as Record<string, unknown>;
      if (!('Type' in r) || typeof r['Type'] !== 'string') {
        this.logger.error(
          `Resource ${displaySafe(logicalId)} missing Type or Type is not a string`
        );
        return false;
      }
    }

    return true;
  }

  getResourcesByType(
    template: CloudFormationTemplate,
    resourceType: string
  ): Map<string, TemplateResource> {
    const resources = new Map<string, TemplateResource>();

    for (const [logicalId, resource] of Object.entries(template.Resources)) {
      if (resource.Type === resourceType) {
        resources.set(logicalId, resource);
      }
    }

    return resources;
  }

  countResources(template: CloudFormationTemplate): number {
    return Object.keys(template.Resources).length;
  }

  /** The returned template shares objects with the input: treat it as read-only. */
  filterResourcesByCondition(
    template: CloudFormationTemplate,
    conditions: Record<string, boolean>
  ): CloudFormationTemplate {
    const filteredResources: Record<string, TemplateResource> = {};
    for (const [logicalId, resource] of Object.entries(template.Resources)) {
      const conditionName = resource.Condition;
      // hasOwn: conditionName is template-controlled.
      if (
        conditionName !== undefined &&
        Object.hasOwn(conditions, conditionName) &&
        conditions[conditionName] === false
      ) {
        this.logger.debug(
          `Excluding resource ${displaySafe(logicalId)} — condition ${displaySafe(conditionName)} is false`
        );
        continue;
      }
      // defineProperty: plain assignment of a `__proto__` logical id drops the resource, which the
      // diff would then DELETE.
      if (logicalId === '__proto__') {
        Object.defineProperty(filteredResources, logicalId, {
          value: resource,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        filteredResources[logicalId] = resource;
      }
    }
    return { ...template, Resources: filteredResources };
  }
}
