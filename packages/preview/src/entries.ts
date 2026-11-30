import { galleryEntries, galleryHead } from "../../hatchmark/gallery/entries.js";
import { THEME_NAMES, themeFor } from "../../hatchmark/src/render/theme.js";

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
  entries: readonly GalleryEntry[];
  head: string;
}

/** The gallery once more in every bundled theme after Default, served under /<theme>/components/. */
export const themes: readonly ThemeGallery[] = THEME_NAMES.filter((name) => name !== "default").map(
  (name) => ({
    name,
    entries: galleryEntries(themeFor(name)),
    head: galleryHead("/_hatchmark/", themeFor(name)),
  }),
);
