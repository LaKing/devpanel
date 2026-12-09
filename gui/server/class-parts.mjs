/*
 * A large class kept in several files. Each part is a class that only holds
 * methods; installParts copies them onto the real class, so `this` in a part
 * method is an instance of the real class and callers see one class.
 *
 * Decision: parts, not a chain of subclasses. A method keeps its text, its
 * descriptor (non-enumerable, writable) and its accessors exactly as a method
 * written in the class body; nothing about the instance changes.
 * Pitfall: a part has no constructor of its own, no fields and no private
 * names; `super` in a part method would mean the part's own (empty) parent.
 */
export function installParts (target, ...parts) {
  for (const part of parts) {
    for (const key of Reflect.ownKeys(part.prototype)) {
      if (key === 'constructor') continue
      if (Object.hasOwn(target.prototype, key)) throw new Error(`${target.name}.${String(key)} is defined twice (in the class and in ${part.name})`)
      Object.defineProperty(target.prototype, key, Object.getOwnPropertyDescriptor(part.prototype, key))
    }
  }
  return target
}
