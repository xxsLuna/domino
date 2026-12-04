import { Dropdown, Label } from '@heroui/react'
import { Icon } from './icons'
import { translate } from './i18n'
import { navBadgeText } from './nav'
import type { NavItem } from '../spec'

/**
 * Primary navigation for a generated app, in the shape each form factor
 * expects: a labeled sidebar on desktop, an icon rail on tablets (both are
 * `.side-nav`, CSS swaps the look) and a bottom tab bar on phones.
 *
 * Badges render through navBadgeText: callers resolve bound badges first
 * (resolveNavItems in nav.ts); anything still not displayable — an
 * unresolved binding, an object, 0 — simply shows no badge.
 */

interface AppNavProps {
  items: NavItem[]
  activeId: string | null
  onSelect: (item: NavItem) => void
}

/** Phones fit five tabs; beyond that the last slot becomes "More". */
const MAX_TABS = 5

export function SideNav({ items, activeId, onSelect }: AppNavProps): React.JSX.Element {
  return (
    <nav className="side-nav" aria-label={translate('ui.nav.primary')}>
      {items.map((item) => (
        <NavButton key={item.id} item={item} active={item.id === activeId} onSelect={onSelect} />
      ))}
    </nav>
  )
}

export function BottomNav({ items, activeId, onSelect }: AppNavProps): React.JSX.Element {
  const overflow = items.length > MAX_TABS
  const tabs = overflow ? items.slice(0, MAX_TABS - 1) : items
  const more = overflow ? items.slice(MAX_TABS - 1) : []
  const moreActive = more.some((i) => i.id === activeId)

  return (
    <nav className="bottom-nav" aria-label={translate('ui.nav.primary')}>
      {tabs.map((item) => (
        <NavButton key={item.id} item={item} active={item.id === activeId} onSelect={onSelect} />
      ))}
      {overflow ? (
        <Dropdown>
          <Dropdown.Trigger className="nav-item" aria-current={moreActive ? 'page' : undefined}>
            <Icon name="more" size={20} />
            <span className="nav-label">{translate('ui.nav.more')}</span>
          </Dropdown.Trigger>
          <Dropdown.Popover placement="top end">
            <Dropdown.Menu
              aria-label={translate('ui.nav.moreAria')}
              onAction={(key) => {
                const item = more.find((i) => i.id === key)
                if (item) onSelect(item)
              }}
            >
              {more.map((item) => {
                const badge = navBadgeText(item.badge)
                return (
                  <Dropdown.Item key={item.id} id={item.id} textValue={item.label}>
                    <Icon name={item.icon} size={16} />
                    <Label>{item.label}</Label>
                    {badge !== undefined ? (
                      <span className="nav-badge ml-auto">{badge}</span>
                    ) : null}
                  </Dropdown.Item>
                )
              })}
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
      ) : null}
    </nav>
  )
}

function NavButton({
  item,
  active,
  onSelect
}: {
  item: NavItem
  active: boolean
  onSelect: (item: NavItem) => void
}): React.JSX.Element {
  const badge = navBadgeText(item.badge)
  return (
    <button
      type="button"
      className="nav-item"
      aria-current={active ? 'page' : undefined}
      title={item.label}
      onClick={() => onSelect(item)}
    >
      <Icon name={item.icon ?? 'dashboard'} size={20} />
      <span className="nav-label">{item.label}</span>
      {badge !== undefined ? <span className="nav-badge">{badge}</span> : null}
    </button>
  )
}
