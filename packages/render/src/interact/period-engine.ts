export interface PeriodView {
  key: string;
  blocks: string;
  caption: string;
  name: string;
  dates?: string;
  nameIsDates: boolean;
  lang?: string;
  presetOnly: string[];
  picks?: { id: string; keys: (string | null)[]; more?: (string | number | boolean)[] }[];
}

export interface Engine {
  view(payload: unknown, key: string, ranges: Record<string, string>): PeriodView | undefined;
  render(data: unknown, ranges: Record<string, string>): { blocks: string; caption: string };
  combine(
    combine: unknown,
    base: string,
    chosen: Record<string, string[]>,
    values: Record<string, (string | number | boolean)[]>,
  ): { data: unknown; periods?: unknown } | undefined;
  zoom(payload: unknown, range: string | undefined): string;
  join(
    shell: { page: unknown; order: unknown },
    parts: unknown[],
  ): { data: unknown; periods?: unknown; segments?: unknown };
  look(palette: string): void;
  restrict(stubs: unknown[], order: readonly string[]): void;
}

let engine: Promise<Engine> | undefined;

function loadScript(src: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`${src} did not load`));
    document.head.append(script);
  });
}

export function loadEngine(src: string, geo: string[] = []): Promise<Engine> {
  engine ??= new Promise<Engine>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => {
      const found = (globalThis as { hatchmarkPeriods?: Engine }).hatchmarkPeriods;
      if (found) resolve(found);
      else reject(new Error("period engine did not load"));
    };
    script.onerror = () => {
      engine = undefined;
      reject(new Error("period engine did not load"));
    };
    Promise.all(geo.map(loadScript)).then(
      () => document.head.append(script),
      () => {
        engine = undefined;
        reject(new Error("map boundaries did not load"));
      },
    );
  });
  return engine;
}
