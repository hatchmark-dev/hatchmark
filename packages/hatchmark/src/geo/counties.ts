import { US_COUNTIES } from "@hatchmark/render/geo/us-counties.js";
import { useCountyRegions } from "./aliases.js";

useCountyRegions(() => US_COUNTIES.regions);
