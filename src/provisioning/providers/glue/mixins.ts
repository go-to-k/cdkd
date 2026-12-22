export type Mixin<T> = T;

// Methods are defined like class methods (non-enumerable, on the prototype) so vi.spyOn on an
// instance works.
export function installMethods(target: { prototype: object }, ...methods: object[]): void {
  for (const members of methods) {
    for (const [name, value] of Object.entries(members)) {
      Object.defineProperty(target.prototype, name, {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  }
}
