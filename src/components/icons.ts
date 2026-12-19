/**
 * Icon registry (Lucide, ISC licence). Icons render as inline SVG at build time: no client JS.
 * Add an icon by importing it here and adding it to the map.
 */
import ArrowRight from '@lucide/astro/icons/arrow-right';
import ArrowUpRight from '@lucide/astro/icons/arrow-up-right';
import BadgeCheck from '@lucide/astro/icons/badge-check';
import Ban from '@lucide/astro/icons/ban';
import Bell from '@lucide/astro/icons/bell';
import CalendarCheck from '@lucide/astro/icons/calendar-check';
import CalendarClock from '@lucide/astro/icons/calendar-clock';
import Check from '@lucide/astro/icons/check';
import ChevronDown from '@lucide/astro/icons/chevron-down';
import CircleCheck from '@lucide/astro/icons/circle-check';
import ClipboardList from '@lucide/astro/icons/clipboard-list';
import Clock from '@lucide/astro/icons/clock';
import CornerDownRight from '@lucide/astro/icons/corner-down-right';
import Eye from '@lucide/astro/icons/eye';
import FileText from '@lucide/astro/icons/file-text';
import Grid3x3 from '@lucide/astro/icons/grid-3x3';
import HandHelping from '@lucide/astro/icons/hand-helping';
import HeartHandshake from '@lucide/astro/icons/heart-handshake';
import Hospital from '@lucide/astro/icons/hospital';
import Hourglass from '@lucide/astro/icons/hourglass';
import House from '@lucide/astro/icons/house';
import IndianRupee from '@lucide/astro/icons/indian-rupee';
import Info from '@lucide/astro/icons/info';
import Languages from '@lucide/astro/icons/languages';
import LayoutDashboard from '@lucide/astro/icons/layout-dashboard';
import Lock from '@lucide/astro/icons/lock';
import LogIn from '@lucide/astro/icons/log-in';
import Mail from '@lucide/astro/icons/mail';
import Menu from '@lucide/astro/icons/menu';
import MessageSquareText from '@lucide/astro/icons/message-square-text';
import Moon from '@lucide/astro/icons/moon';
import Phone from '@lucide/astro/icons/phone';
import PhoneCall from '@lucide/astro/icons/phone-call';
import PhoneMissed from '@lucide/astro/icons/phone-missed';
import Repeat from '@lucide/astro/icons/repeat';
import Scale from '@lucide/astro/icons/scale';
import ShieldCheck from '@lucide/astro/icons/shield-check';
import SlidersHorizontal from '@lucide/astro/icons/sliders-horizontal';
import Smartphone from '@lucide/astro/icons/smartphone';
import Stethoscope from '@lucide/astro/icons/stethoscope';
import Ticket from '@lucide/astro/icons/ticket';
import TriangleAlert from '@lucide/astro/icons/triangle-alert';
import Users from '@lucide/astro/icons/users';
import X from '@lucide/astro/icons/x';

export const icons = {
  'arrow-right': ArrowRight,
  'arrow-up-right': ArrowUpRight,
  'badge-check': BadgeCheck,
  ban: Ban,
  bell: Bell,
  'calendar-check': CalendarCheck,
  'calendar-clock': CalendarClock,
  check: Check,
  'chevron-down': ChevronDown,
  'circle-check': CircleCheck,
  'clipboard-list': ClipboardList,
  clock: Clock,
  'corner-down-right': CornerDownRight,
  eye: Eye,
  'file-text': FileText,
  'grid-3x3': Grid3x3,
  'hand-helping': HandHelping,
  'heart-handshake': HeartHandshake,
  hospital: Hospital,
  hourglass: Hourglass,
  house: House,
  'indian-rupee': IndianRupee,
  info: Info,
  languages: Languages,
  'layout-dashboard': LayoutDashboard,
  lock: Lock,
  'log-in': LogIn,
  mail: Mail,
  menu: Menu,
  'message-square-text': MessageSquareText,
  moon: Moon,
  phone: Phone,
  'phone-call': PhoneCall,
  'phone-missed': PhoneMissed,
  repeat: Repeat,
  scale: Scale,
  'shield-check': ShieldCheck,
  'sliders-horizontal': SlidersHorizontal,
  smartphone: Smartphone,
  stethoscope: Stethoscope,
  ticket: Ticket,
  'triangle-alert': TriangleAlert,
  users: Users,
  x: X,
} as const;

export type IconName = keyof typeof icons;
