import { useState } from "react";
import { fileUrl, type CatalogItem } from "../api";

// The game's 48x48 HOME Menu icon; without one (or when it fails to load), a coloured square with
// letters, as the app draws it.
export function GameIcon({ api, item, size = 48 }: { api: string; item: CatalogItem; size?: number }) {
  const [broken, setBroken] = useState(false);

  if (item.icon && !broken) {
    return (
      <img
        className="game-icon"
        src={fileUrl(api, item.icon)}
        width={size}
        height={size}
        alt=""
        loading="lazy"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <div className="game-icon game-icon--letters" style={{ width: size, height: size, background: colorOf(item.slug) }} aria-hidden="true">
      {initials(item.title)}
    </div>
  );
}

const COLORS = ["#dc2626", "#16a34a", "#ea580c", "#15803d", "#db2777", "#7c3aed", "#0891b2", "#2563eb"];

function colorOf(slug: string): string {
  let hash = 0;
  for (const ch of slug) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[hash % COLORS.length];
}

function initials(title: string): string {
  const words = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.slice(0, 2).map((w) => w[0]).join("").toUpperCase();
}

// The card's and the page's big picture: the website image (box art) when there is one, else the
// banner the console shows, letterboxed on the game's colour.
export function Cover({ api, item, className }: { api: string; item: CatalogItem; className: string }) {
  const [broken, setBroken] = useState(false);
  if (item.web_image && !broken) {
    return (
      <div className={className}>
        <img className="cover__art" src={fileUrl(api, item.web_image)} alt="" loading="lazy" onError={() => setBroken(true)} />
      </div>
    );
  }
  return (
    <div className={`${className} cover--banner`} style={{ background: colorOf(item.slug) }}>
      {item.banner && <img className="cover__banner" src={fileUrl(api, item.banner)} alt="" loading="lazy" />}
    </div>
  );
}
