import { RAMP } from '../three/palette';

export type NavIcon = 'home' | 'meetups' | 'talks';

export interface NavItem {
  label: string;
  href: string;
  icon: NavIcon;
  // the thumb takes the elevation colour of its segment: low, mid, high, like the progress bars
  color: string;
}

// order matters: it is the order of the segments, top to bottom, and sets the direction of page transitions
export const NAV_ITEMS: NavItem[] = [
  { label: 'Home', href: '/', icon: 'home', color: RAMP[2] },
  { label: 'Meetups', href: '/meetups', icon: 'meetups', color: RAMP[4] },
  { label: 'Talks', href: '/talks', icon: 'talks', color: RAMP[6] },
];

// '/talks/' and '/talks' are the same page
export const normalisePath = (path: string) => path.replace(/\/+$/, '') || '/';
