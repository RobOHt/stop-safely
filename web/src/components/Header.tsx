import type { PageRoute } from '../router';

interface HeaderProps {
  currentPage: PageRoute;
}

const NAV_ITEMS: { page: PageRoute; href: string; label: string }[] = [
  { page: 'lab', href: '#/', label: 'Lab' },
  { page: 'report', href: '#/report', label: 'Test report' },
  { page: 'install', href: '#/install', label: 'Gorgias setup' },
  { page: 'about', href: '#/about', label: 'About' },
];

export function Header({ currentPage }: HeaderProps) {
  return (
    <header className="site-header">
      <div className="header-inner">
        <div className="brand">
          <a href="#/" className="brand-title" style={{ textDecoration: 'none' }}>
            Stop Safely
          </a>
          <p className="brand-subtitle">
            Fault injection lab for AI support cancellations across Shopify, ShipBob, and Gorgias
          </p>
        </div>

        <nav className="site-nav" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => (
            <a
              key={item.page}
              href={item.href}
              className={`nav-link${currentPage === item.page ? ' active' : ''}`}
              aria-current={currentPage === item.page ? 'page' : undefined}
            >
              {item.label}
            </a>
          ))}
        </nav>
      </div>
    </header>
  );
}
