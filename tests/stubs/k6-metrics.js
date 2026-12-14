export const created = new Map();
class Metric {
  constructor(name, isTime) {
    this.name = name;
    this.isTime = isTime === true;
    this.values = [];
    created.set(name, this);
  }
  add(value) {
    this.values.push(value);
  }
}
export class Trend extends Metric {}
export class Rate extends Metric {}
export class Counter extends Metric {}
export class Gauge extends Metric {}
