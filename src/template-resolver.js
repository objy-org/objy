import { stableKey } from "./query.js";
import { compileTemplateValues, materializeStructure, previewStructure, visitStructureDefaults } from "./structure.js";

// Derived rules live only for one operation, never beside the stored objects.
export class TemplateResolver {
  constructor({ node, find, maxObjects, maxBytes, signal }) {
    Object.assign(this, { node, find, maxObjects, maxBytes, signal });
    this.plans = new Map();
    this.sources = new Map();
    this.objects = 0;
    this.sourceBytes = 0;
    this.appliedBytes = 0;
  }

  plan(database, collection, object) {
    const key = `${database}\0${collection}`;
    if (!this.plans.has(key)) {
      const target = this.node.db.getCollection(database, collection);
      this.plans.set(key, [
        ...(target?.templateRules || []).map((rule) => ({ ...rule, values: null })),
        ...(target?.structurePlan || []),
      ]);
    }
    const plan = this.plans.get(key);
    for (const rule of plan) {
      if (rule.values === null && rule.matches(object)) return this._load(database, plan, object);
    }
    return plan;
  }

  async _load(database, plan, object) {
    for (const rule of plan) {
      if (rule.values !== null || !rule.matches(object)) continue;
      this.signal?.throwIfAborted();
      const source = `${database}\0${rule.collection}\0${stableKey(rule.query)}`;
      if (!this.sources.has(source)) this.sources.set(source, this._values(database, rule.collection, rule.query));
      rule.values = await this.sources.get(source);
    }
    return plan;
  }

  async _values(database, collection, query) {
    const values = [];
    try {
      for await (const object of this.find(database, collection, query, this)) {
        this.signal?.throwIfAborted();
        this.objects++;
        this.sourceBytes += Buffer.byteLength(JSON.stringify(object));
        if (this.objects > this.maxObjects || this.sourceBytes > this.maxBytes) throw templateLimit();
        const entries = compileTemplateValues(object);
        for (const entry of entries) entry.bytes = Buffer.byteLength(JSON.stringify(entry.value));
        for (const entry of entries) values.push(entry);
      }
    } catch (error) {
      if (error.status) throw error;
      throw Object.assign(new Error(`template source ${database}/${collection}: ${error.message}`, { cause: error }), { status: 503 });
    }
    return values;
  }

  apply(database, collection, object) {
    const plan = this.plan(database, collection, object);
    const apply = (ready) => materializeStructure(object, ready, (entry) => this.reserve(entry));
    return Array.isArray(plan) ? apply(plan) : plan.then(apply);
  }

  async preview(database, collection, object, includeValues) {
    const plan = await this.plan(database, collection, object);
    const reserve = (entry) => this.reserve(entry);
    if (includeValues) return previewStructure(object, plan, reserve);
    visitStructureDefaults(object, plan, reserve);
    return object;
  }

  reserve(entry) {
    this.appliedBytes += entry.bytes || 0;
    if (this.appliedBytes > this.maxBytes) throw templateLimit();
  }
}

function templateLimit() {
  return Object.assign(new Error("template operation exceeds the configured bulk object/byte budget"), { status: 413 });
}
