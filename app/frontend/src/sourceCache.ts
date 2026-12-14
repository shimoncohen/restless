import type { SourceItem } from './api';

type Load = (environment: string, scenario: string, source: string, target: string) => Promise<SourceItem[]>;

/** One request per source and target for as long as the cache lives; a failed one is forgotten so a later try asks again. */
export function sourceItemsCache(load: Load): Load {
  const answers = new Map<string, Promise<SourceItem[]>>();
  return (environment, scenario, source, target) => {
    const key = JSON.stringify([environment, scenario, source, target]);
    let answer = answers.get(key);
    if (!answer) {
      answer = load(environment, scenario, source, target);
      answers.set(key, answer);
      answer.catch(() => answers.delete(key));
    }
    return answer;
  };
}
