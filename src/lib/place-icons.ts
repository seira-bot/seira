import { BookOpen, Bot, Briefcase, Building2, Camera, Code, Coffee, FlaskConical, Gamepad2, GraduationCap, Globe, Heart, Leaf, Music, Palette, Rocket, ShoppingBag, Sparkles, Star, Store, Terminal, Users, Wrench, Zap, type LucideIcon } from "lucide-react";
import type { PlaceIcon } from "../../electron/rail-arrange.mjs";
import type { LocaleKey } from "@/locales";

export const PLACE_ICON_COMPONENT = {
  briefcase: Briefcase, building: Building2, store: Store, "shopping-bag": ShoppingBag, code: Code, terminal: Terminal, rocket: Rocket, users: Users,
  heart: Heart, star: Star, zap: Zap, globe: Globe, bot: Bot, sparkles: Sparkles, coffee: Coffee, "book-open": BookOpen, "graduation-cap": GraduationCap,
  wrench: Wrench, "flask-conical": FlaskConical, leaf: Leaf, palette: Palette, music: Music, camera: Camera, "gamepad-2": Gamepad2,
} as const satisfies Record<PlaceIcon, LucideIcon>;

export const PLACE_ICON_LABEL = {
  briefcase: "rail.iconName.briefcase", building: "rail.iconName.building", store: "rail.iconName.store", "shopping-bag": "rail.iconName.shopping-bag",
  code: "rail.iconName.code", terminal: "rail.iconName.terminal", rocket: "rail.iconName.rocket", users: "rail.iconName.users", heart: "rail.iconName.heart",
  star: "rail.iconName.star", zap: "rail.iconName.zap", globe: "rail.iconName.globe", bot: "rail.iconName.bot", sparkles: "rail.iconName.sparkles",
  coffee: "rail.iconName.coffee", "book-open": "rail.iconName.book-open", "graduation-cap": "rail.iconName.graduation-cap", wrench: "rail.iconName.wrench",
  "flask-conical": "rail.iconName.flask-conical", leaf: "rail.iconName.leaf", palette: "rail.iconName.palette", music: "rail.iconName.music",
  camera: "rail.iconName.camera", "gamepad-2": "rail.iconName.gamepad-2",
} as const satisfies Record<PlaceIcon, LocaleKey>;

export const PLACE_ICON_ORDER = Object.keys(PLACE_ICON_COMPONENT) as PlaceIcon[];
