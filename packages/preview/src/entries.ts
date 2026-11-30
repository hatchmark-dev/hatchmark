import { galleryEntries, galleryHead } from "../../hatchmark/gallery/entries.js";
import { DEFAULT_THEME, THEME_NAMES, themeFor } from "../../hatchmark/src/render/theme.js";

export interface GalleryEntry {
  component: string;
  variant: string;
  title: string;
  html: string;
}

export const entries: readonly GalleryEntry[] = galleryEntries();

export const head = galleryHead("/_hatchmark/");

export interface ThemeGallery {
  name: string;
  label: string;
  entries: readonly GalleryEntry[];
  head: string;
}

/** The gallery once more in every bundled theme after the default one, served under /<theme>/components/. */
export const themes: readonly ThemeGallery[] = THEME_NAMES.filter(
  (name) => name !== DEFAULT_THEME.id,
).map((name) => ({
  name,
  label: themeFor(name).name,
  entries: galleryEntries(themeFor(name)),
  head: galleryHead("/_hatchmark/", themeFor(name)),
}));
