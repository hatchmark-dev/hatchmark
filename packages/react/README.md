# @hatchmark/react

Hatchmark charts in React and Next.js apps. [Hatchmark](https://hatchmark.dev) is open-source BI for people and agents.

```sh
npm install @hatchmark/react
```

```tsx
import { HatchmarkChart, HatchmarkProvider } from "@hatchmark/react";

export function Revenue() {
  return (
    <HatchmarkProvider endpoint="https://bi.example.com/api/v1">
      <HatchmarkChart block="sales.revenue_trend" period="last_90_days" />
      <HatchmarkChart block="sales.revenue_by_region" filters={{ channel: "Social" }} />
    </HatchmarkProvider>
  );
}
```

See [Embed charts in your app](https://hatchmark.dev/docs/guides/embed) for `useHatchmarkBlock` and server rendering in Next.js.

## License

[Apache License 2.0](https://github.com/hatchmark-dev/hatchmark/blob/main/LICENSE)
