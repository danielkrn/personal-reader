import type { SVGProps } from 'react';
import {
  Activity, Archive, ArrowDown, ArrowUp, BookOpen, Bookmark, Check, ChevronLeft,
  ChevronsUpDown, ChevronRight, CircleAlert, Clock3, Ellipsis, Eye, EyeOff,
  FileText, Folder, Image, Info, Megaphone, Search, SlidersHorizontal, X,
  Copy, Download, RefreshCw,
} from 'lucide-react';

const icons = {
  activity: Activity,
  archive: Archive,
  'arrow-down': ArrowDown,
  'arrow-up': ArrowUp,
  'book-open': BookOpen,
  bookmark: Bookmark,
  check: Check,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  'chevrons-up-down': ChevronsUpDown,
  'circle-alert': CircleAlert,
  'clock-3': Clock3,
  copy: Copy,
  download: Download,
  ellipsis: Ellipsis,
  eye: Eye,
  'eye-off': EyeOff,
  'file-text': FileText,
  folder: Folder,
  image: Image,
  info: Info,
  megaphone: Megaphone,
  search: Search,
  'refresh-cw': RefreshCw,
  'sliders-horizontal': SlidersHorizontal,
  x: X,
} as const;

export type IconName = keyof typeof icons;

export default function Icon({ name, ...props }: SVGProps<SVGSVGElement> & { name: IconName }) {
  const Component = icons[name];
  return <Component aria-hidden="true" focusable="false" width={18} height={18} strokeWidth={2} {...props} />;
}
