# @hatchmark/elements

Hatchmark charts in any web page, as `<hatchmark-chart>` and `<hatchmark-scope>` custom elements. [Hatchmark](https://hatchmark.dev) is open-source BI for people and agents.

```html
<script type="module" src="https://bi.example.com/_hatchmark/static/elements.js"></script>

<hatchmark-scope endpoint="https://bi.example.com/api/v1">
  <hatchmark-chart block="sales.revenue_trend"></hatchmark-chart>
  <hatchmark-chart block="sales.revenue_by_region"></hatchmark-chart>
</hatchmark-scope>
```

Charts in one scope share its endpoint and theme, and a pick in one filters the others. See [Embed charts in your app](https://hatchmark.dev/docs/guides/embed).

## License

[Apache License 2.0](https://github.com/hatchmark-dev/hatchmark/blob/main/LICENSE)
