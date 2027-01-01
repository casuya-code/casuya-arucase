import { useState, useEffect, useRef } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import './AdminSidebar.css';

/** Matches routes that use `requiredAdmin` (subjects, etc.) — not all leadership roles. */
const ADMIN_LIKE_ROLES = ['admin', 'superadmin'];

const CategoryGuideLabel = ({ name }) => (
  <span className="category-header__label">
    <span className="category-marker" aria-hidden="true" />
    <span className="category-title-text">{name}</span>
  </span>
);

const AdminSidebar = () => {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const location = useLocation();

  // Accordion: only one category open at a time, for both admin and staff.
  const [expandedCategories, setExpandedCategories] = useState([]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem('adminSidebarOpenCategoryV2');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length === 1) {
          setExpandedCategories(parsed);
        }
      }
    } catch { /* ignore parse error */ }
  }, []);

  const { user, logout, refreshUser, getAdminAllowedModules } = useAuth();

  const isAdminLike = user?.role && ADMIN_LIKE_ROLES.includes(user.role);

  // Keep admin module allowlists fresh so SUPERADMIN re-allocations apply without re-login.
  useEffect(() => {
    if (isAdminLike) {
      refreshUser().catch(() => {});
    }
  }, [isAdminLike, refreshUser]);
  const sidebarTitle = isAdminLike ? 'Admin Panel' : 'Staff Portal';

  const isCategoryExpanded = (catIndex) =>
    Boolean(filteredNavigationItems[catIndex]?.alwaysOpen) ||
    expandedCategories.includes(catIndex);

  const toggleCategory = (index) => {
    setExpandedCategories((prev) => {
      const next = prev.includes(index) ? [] : [index];
      try {
        localStorage.setItem('adminSidebarOpenCategoryV2', JSON.stringify(next));
      } catch { /* ignore storage errors */ }
      return next;
    });
  };

  // Helper: get modules array from user.permissions
  const getUserModules = () => {
    if (!user?.permissions) return [];
    try {
      const perms = typeof user.permissions === 'string'
        ? JSON.parse(user.permissions)
        : user.permissions;
      return Array.isArray(perms.modules) ? perms.modules : [];
    } catch {
      return [];
    }
  };

  const userModules = getUserModules();

  // Default form for deep analytics links (must match `Analytics.jsx` form slugs)
  const defaultAnalyticsForm = 'FORM I';

  const isSuperAdmin = isAdminLike && user.role.toLowerCase() === 'superadmin';
  // Admin allowlist set by SUPERADMIN (from AuthContext, fresh via /auth/me).
  // null = unrestricted (unconfigured/legacy or explicit 'all'); [] = no access (fail closed).
  const adminAllowedModules = isSuperAdmin ? null : getAdminAllowedModules();

  // Check if current user can see a given navigation item
  // - Superadmin: see everything
  // - Admin: restricted to the allowlist SUPERADMIN set (unconfigured/'all' = everything, empty = nothing)
  // - Non-admin: must have the item's moduleId, any of moduleIds, or 'all' if provided
  const canSeeItem = (item) => {
    if (!user) return false;
    if (item.path === '/admin') return true;
    if (isSuperAdmin) return true;
    if (item.superAdminOnly) return false;

    if (isAdminLike) {
      if (adminAllowedModules === null) return true;
      const ids = item.moduleIds && Array.isArray(item.moduleIds)
        ? item.moduleIds
        : (item.moduleId ? [item.moduleId] : []);
      if (ids.length === 0) return true; // no moduleId -> cannot be restricted
      return ids.some((id) => adminAllowedModules.includes(id));
    }

    if (item.moduleIds && Array.isArray(item.moduleIds)) {
      return (
        userModules.includes('all') ||
        item.moduleIds.some((id) => userModules.includes(id))
      );
    }

    if (!item.moduleId) {
      // Items without moduleId are admin-only
      return false;
    }

    return userModules.includes('all') || userModules.includes(item.moduleId);
  };

  // Admin navigation items: short labels for scanning, full names in tooltips.
  // Every route/module permission is preserved; only grouping and labels change.
  const navigationItems = [
    {
      category: 'Dashboard',
      alwaysOpen: true,
      items: [
        { path: '/admin', label: 'Dashboard', icon: 'fa-tachometer-alt' },
      ],
    },
    {
      category: 'Students',
      fullName: 'Student Management',
      items: [
        {
          path: '/admin/students/registration',
          label: 'Register',
          fullLabel: 'Student Registration',
          icon: 'fa-user-plus',
          key: 'student-registration',
          moduleIds: [
            'student_registration_form_i_iv',
            'student_registration_form_v_vi',
            'student_registration',
          ],
        },
        { path: '/students/list', label: 'List', fullLabel: 'Student List', icon: 'fa-list', moduleIds: ['student_registration_form_i_iv', 'student_registration', 'student_list'] },
        { path: '/admin/students/photos', label: 'Photos', icon: 'fa-camera', moduleId: 'student_photo' },
        { path: '/admin/students/parishes', label: 'Parishes', icon: 'fa-place-of-worship', moduleId: 'student_parishes' },
      ],
    },
    {
      category: 'Pre-Form One',
      items: [
        { path: '/admin/pre-form-one', label: 'Register', fullLabel: 'Pre-Form One Registration', icon: 'fa-child', moduleId: 'student_registration_pre_form' },
        { path: '/admin/pre-parishes', label: 'Parishes', fullLabel: 'Pre-Form One Parishes', icon: 'fa-place-of-worship', moduleId: 'pre_parishes' },
        { path: '/admin/pre-form-one-interview-subjects', label: 'Interview', fullLabel: 'Pre-Form One Interview Subjects', icon: 'fa-book', moduleIds: ['student_registration_pre_form', 'interview_subjects'] },
        { path: '/admin/pre-form-one-continuing-subjects', label: 'Continuing', fullLabel: 'Pre-Form One Continuing Subjects', icon: 'fa-book-open', moduleIds: ['student_registration_pre_form', 'continuing_subjects'] },
        { path: '/admin/pre-form-one-scores', label: 'Scores', fullLabel: 'Pre-Form One Score Entry', icon: 'fa-graduation-cap', moduleId: 'pre_form_one_scores' },
        { path: '/admin/pre-form-one-promotion', label: 'Promotion', fullLabel: 'Pre-Form One Promotion', icon: 'fa-graduation-cap', moduleId: 'pre_form_one_promotion' },
        { path: '/admin/pre-form-one-results', label: 'Results', fullLabel: 'Pre-Form One Results', icon: 'fa-clipboard-check', moduleId: 'pre_form_one_results' },
        { path: '/admin/pre-form-one-teachers', label: 'Teachers', fullLabel: 'Pre-Form One Teachers', icon: 'fa-chalkboard-teacher', moduleIds: ['student_registration_pre_form', 'continuing_subjects'] },
      ],
    },
    {
      category: 'Pre-Comments',
      fullName: 'Pre-Form One Comments',
      items: [
        { path: '/admin/pre-sala', label: 'Sala', fullLabel: 'Pre-Form One Sala', icon: 'fa-comments', moduleId: 'pre_sala_comments' },
        { path: '/admin/pre-huduma', label: 'Huduma', fullLabel: 'Pre-Form One Huduma', icon: 'fa-hands-helping', moduleId: 'pre_huduma_comments' },
        { path: '/admin/pre-tabia', label: 'Tabia', fullLabel: 'Pre-Form One Tabia', icon: 'fa-user-check', moduleId: 'pre_tabia_comments' },
        { path: '/admin/pre-michezo', label: 'Michezo', fullLabel: 'Pre-Form One Michezo', icon: 'fa-running', moduleId: 'pre_michezo_comments' },
        { path: '/admin/pre-taaluma', label: 'Taaluma', fullLabel: 'Pre-Form One Taaluma', icon: 'fa-book-open', moduleId: 'pre_taaluma_comments' },
        { path: '/admin/pre-mwalimu-comments', label: 'Mwalimu', fullLabel: 'Pre-Form One Mwalimu', icon: 'fa-user-graduate', moduleId: 'pre_mwalimu_taaluma_comments' },
        { path: '/admin/pre-mkuu-comments', label: 'Mkuu', fullLabel: 'Pre-Form One Mkuu', icon: 'fa-crown', moduleId: 'pre_mkuu_shule_comments' },
        { path: '/admin/pre-tabia-mwenendo', label: 'Conduct', fullLabel: 'Pre-Form One Tabia na Mwenendo', icon: 'fa-balance-scale', moduleId: 'pre_tabia_mwenendo_comments' },
      ],
    },
    {
      category: 'Academics',
      fullName: 'Academic Management',
      items: [
        { path: '/admin/subjects', label: 'Subjects', icon: 'fa-book', moduleId: 'subject_management' },
        { path: '/admin/score-entry', label: 'Scores', fullLabel: 'Score Entry', icon: 'fa-graduation-cap', moduleId: 'individual_scores' },
        { path: '/admin/dta-monitor', label: 'DTA', fullLabel: 'DTA Monitor', icon: 'fa-history', moduleId: 'dta_monitor' },
        { path: '/admin/teachers', label: 'Teachers', icon: 'fa-chalkboard-teacher', moduleId: 'teachers_management' },
        { path: '/admin/grades', label: 'Grades', icon: 'fa-award', moduleId: 'grades' },
        { path: '/admin/marks-config', label: 'Marks', fullLabel: 'Marks Config', icon: 'fa-calendar-alt', moduleId: 'marks_config' },
      ],
    },
    {
      category: 'Comments',
      fullName: 'Comments & Assessment',
      items: [
        { path: '/admin/sala', label: 'Sala', icon: 'fa-comments', moduleId: 'sala_comments' },
        { path: '/admin/huduma', label: 'Huduma', icon: 'fa-hands-helping', moduleId: 'huduma_comments' },
        { path: '/admin/tabia', label: 'Tabia', icon: 'fa-user-check', moduleId: 'tabia_comments' },
        { path: '/admin/michezo', label: 'Michezo', icon: 'fa-running', moduleId: 'michezo_comments' },
        { path: '/admin/taaluma', label: 'Taaluma', icon: 'fa-book-open', moduleId: 'taaluma_comments' },
        { path: '/admin/mwalimu-comments', label: 'Mwalimu', icon: 'fa-user-graduate', moduleId: 'mwalimu_taaluma_comments' },
        { path: '/admin/mkuu-comments', label: 'Mkuu', icon: 'fa-crown', moduleId: 'mkuu_shule_comments' },
        { path: '/admin/tabia-mwenendo', label: 'Conduct', fullLabel: 'Tabia & Mwenendo', icon: 'fa-balance-scale', moduleId: 'tabia_mwenendo_comments' },
      ],
    },
    {
      category: 'Results',
      fullName: 'Results, Reports & Analytics',
      items: [
        { path: '/admin/results/monthly', label: 'Monthly', fullLabel: 'Monthly Results', icon: 'fa-clipboard-list', moduleId: 'monthly_results' },
        { path: '/reports/individual', label: 'Student Report', icon: 'fa-file-alt', moduleId: 'individual_report' },
        { path: '/reports/bulk', label: 'Bulk Report', icon: 'fa-copy', moduleId: 'bulk_report' },
        { path: '/admin/analytics', label: 'View', fullLabel: 'Analytics View', icon: 'fa-chart-line', moduleId: 'analytics_view' },
        {
          path: `/admin/analytics/${encodeURIComponent(defaultAnalyticsForm)}/student-track`,
          label: 'Track',
          fullLabel: 'Student Tracking',
          icon: 'fa-user-check',
          moduleId: 'analytics_student_tracking',
          key: 'analytics-student-track',
        },
        {
          path: `/admin/analytics/${encodeURIComponent(defaultAnalyticsForm)}/solutions`,
          label: 'Solve',
          fullLabel: 'Analytics Solutions',
          icon: 'fa-lightbulb',
          moduleId: 'analytics_solutions',
          key: 'analytics-solutions',
        },
        { path: '/admin/analytics/all-forms-averages', label: 'Averages', fullLabel: 'Form Averages', icon: 'fa-chart-bar', moduleId: 'analytics_form_averages' },
        { path: '/admin/analytics/promo', label: 'Promo', fullLabel: 'Analytics Promotion', icon: 'fa-bullhorn', moduleId: 'analytics_promo' },
      ],
    },
    {
      category: 'Finance',
      items: [
        { path: '/admin/fees', label: 'Fees', icon: 'fa-money-bill-wave', moduleId: 'fees_announcements' },
        { path: '/admin/debts', label: 'Debts', icon: 'fa-money-bill-wave', moduleId: 'individual_debt' },
        { path: '/admin/pre-form-one-fees', label: 'Pre-Fees', fullLabel: 'Pre-Form One Fees', icon: 'fa-money-bill-wave', moduleId: 'pre_form_one_fees' },
        { path: '/admin/pre-form-one-debts', label: 'Pre-Debts', fullLabel: 'Pre-Form One Debts', icon: 'fa-money-bill-wave', moduleId: 'pre_form_one_debts' },
      ],
    },
    {
      category: 'Website',
      fullName: 'Public Website',
      items: [
        { path: '/admin/public-pages', label: 'Pages', fullLabel: 'Public Pages', icon: 'fa-globe', moduleId: 'public_pages' },
        { path: '/admin/news', label: 'News', icon: 'fa-newspaper', moduleId: 'news_announcements' },
        { path: '/admin/announcements', label: 'Announce', fullLabel: 'Announcements', icon: 'fa-bullhorn', moduleId: 'announcements' },
        { path: '/admin/gallery', label: 'Gallery', icon: 'fa-images', moduleId: 'gallery' },
        { path: '/admin/admission-applications', label: 'Applicants', fullLabel: 'Admission Applications', icon: 'fa-file-signature', moduleId: 'admission_applications' },
        { path: '/admin/admission-letters', label: 'Letters', fullLabel: 'Admission Letters', icon: 'fa-file-pdf', moduleId: 'admission_letters' },
        { path: '/admin/faqs', label: 'FAQs', icon: 'fa-question-circle', moduleId: 'faqs' },
        { path: '/admin/department-contacts', label: 'Contacts', fullLabel: 'Department Contacts', icon: 'fa-address-book', moduleId: 'department_contacts' },
      ],
    },
    {
      category: 'School',
      fullName: 'School & Branding',
      items: [
        { path: '/admin/school-branding', label: 'Branding', fullLabel: 'School Branding', icon: 'fa-palette', moduleId: 'school_branding' },
        { path: '/admin/branding/logo', label: 'Logo', icon: 'fa-image', moduleId: 'school_branding' },
        { path: '/admin/branding/stamp', label: 'Stamp', icon: 'fa-stamp', moduleId: 'school_branding' },
        { path: '/admin/branding/authority', label: 'Authority', icon: 'fa-shield-alt', moduleId: 'school_branding' },
        { path: '/admin/necta-urls', label: 'NECTA', icon: 'fa-link', moduleId: 'necta_urls' },
        { path: '/admin/staff-profiles', label: 'Profiles', fullLabel: 'Staff Profiles', icon: 'fa-id-badge', moduleId: 'staff_profiles' },
        { path: '/admin/pass-ids', label: 'ID', fullLabel: 'Pass IDs', icon: 'fa-key', moduleId: 'pass_ids' },
      ],
    },
    {
      category: 'System',
      fullName: 'Administration & System',
      items: [
        { path: '/admin/administrators', label: 'Admin', fullLabel: 'Administrators', icon: 'fa-user-shield', moduleId: 'administrators' },
        { path: '/admin/users', label: 'Users', icon: 'fa-users-cog', moduleId: 'user_management' },
        { path: '/admin/promotion', label: 'Promotion', icon: 'fa-graduation-cap', moduleId: 'promotion' },
        { path: '/admin/database-backups', label: 'Backup', fullLabel: 'Database Backups', icon: 'fa-database', moduleId: 'database_backups' },
        { path: '/admin/maintenance', label: 'Maintenance', icon: 'fa-tools', superAdminOnly: true },
        { path: '/admin/ai-matters', label: 'AI Docs', fullLabel: 'AI Matters', icon: 'fa-robot', moduleId: 'ai_matters' },
        { path: '/admin/user-commands', label: 'Help Logs', fullLabel: 'User Commands', icon: 'fa-comments', moduleId: 'user_commands' },
      ],
    },
  ];

  // Filter navigation items based on permissions
  const filteredNavigationItems = navigationItems
    .map(category => {
      const visibleItems = category.items.filter(canSeeItem);
      return { ...category, items: visibleItems };
    })
    .filter(category => category.items.length > 0);


  const isActive = (path) => {
    if (path === '/admin') {
      return location.pathname === '/admin';
    }
    return location.pathname === path || location.pathname.startsWith(path + '/');
  };

  // Re-open the active section when permissions finish loading as well as on navigation.
  const visibleNavKey = filteredNavigationItems
    .map(category => category.items.map(item => item.path).join('|'))
    .join('~');

  // Ref for keyboard navigation
  const navRef = useRef(null);

  // Open only the accordion containing the active route (Dashboard is always visible).
  useEffect(() => {
    const activeIdx = filteredNavigationItems.findIndex(cat =>
      !cat.alwaysOpen && cat.items.some(item => isActive(item.path))
    );
    if (activeIdx !== -1) {
      setExpandedCategories((prev) =>
        prev.length === 1 && prev[0] === activeIdx ? prev : [activeIdx]
      );
    }
  }, [location.pathname, visibleNavKey]);

  // Scroll active item into view — delayed to avoid jumping during accordion animation
  useEffect(() => {
    const navEl = navRef.current;
    if (!navEl) return;
    const timer = setTimeout(() => {
      const activeItem = navEl.querySelector('.nav-item.active, .mobile-nav-item.active');
      if (activeItem) {
        const navRect = navEl.getBoundingClientRect();
        const itemRect = activeItem.getBoundingClientRect();
        const itemTop = itemRect.top - navRect.top + navEl.scrollTop;
        const itemBottom = itemTop + itemRect.height;
        if (itemTop < navEl.scrollTop || itemBottom > navEl.scrollTop + navRect.height) {
          activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [location.pathname]);

  // Keyboard navigation
  const handleNavKeyDown = (e) => {
    const items = e.currentTarget.querySelectorAll('.nav-item, .mobile-nav-item');
    const currentIdx = Array.from(items).indexOf(document.activeElement);
    if (currentIdx === -1) return;

    let nextIdx;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      nextIdx = (currentIdx + 1) % items.length;
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      nextIdx = (currentIdx - 1 + items.length) % items.length;
    } else {
      return;
    }

    items[nextIdx]?.focus();
  };

  // Close menu when clicking outside
  const handleOverlayClick = () => {
    setMobileMenuOpen(false);
  };

  // Prevent body scroll when menu is open
  useEffect(() => {
    if (mobileMenuOpen) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => {
      document.body.style.overflow = '';
    };
  }, [mobileMenuOpen]);

  // Close menu on route change
  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname]);

  return (
    <>
      {/* Mobile Menu Toggle Button */}
      <button 
        className="admin-mobile-menu-toggle"
        onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
        aria-label={`Toggle ${sidebarTitle.toLowerCase()} menu`}
        aria-expanded={mobileMenuOpen}
      >
        <i className={`fas ${mobileMenuOpen ? 'fa-times' : 'fa-bars'}`}></i>
        <span className="menu-toggle-text">{mobileMenuOpen ? 'Close' : 'Menu'}</span>
      </button>

      {/* Mobile Menu Overlay */}
      {mobileMenuOpen && (
        <div 
          className="admin-mobile-menu-overlay" 
          onClick={handleOverlayClick}
          aria-hidden="true"
        ></div>
      )}

      {/* Sidebar */}
      <aside className={`admin-sidebar ${sidebarCollapsed ? 'collapsed' : ''} ${mobileMenuOpen ? 'mobile-open' : ''}`}>
        <div className="sidebar-header">
          <div className="sidebar-logo">
            <span className="sidebar-logo__icon">
              <i className="fas fa-graduation-cap"></i>
            </span>
            {!sidebarCollapsed && (
              <span className="sidebar-logo__text">
                <span className="sidebar-logo__title">ARUCASE</span>
                <span className="sidebar-logo__subtitle">{sidebarTitle}</span>
              </span>
            )}
          </div>
          <button
            className="sidebar-toggle"
            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
            aria-label="Toggle sidebar"
          >
            <i className={`fas ${sidebarCollapsed ? 'fa-angle-right' : 'fa-angle-left'}`}></i>
          </button>
        </div>

        <nav className="sidebar-nav" ref={navRef} onKeyDown={handleNavKeyDown}>
          {/* Desktop Navigation - Grouped by Category */}
          <div className="sidebar-nav-desktop">
            {filteredNavigationItems.map((category, catIndex) => {
              const isExpanded = isCategoryExpanded(catIndex);
              return (
                <div key={catIndex} className={`nav-category ${isExpanded ? 'expanded' : ''}`}>
                  {!sidebarCollapsed && (
                    category.alwaysOpen ? (
                      <div className="category-header category-header--static" title={category.fullName || category.category}>
                        <CategoryGuideLabel name={category.category} />
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="category-header"
                        onClick={() => toggleCategory(catIndex)}
                        aria-expanded={isExpanded}
                        title={category.fullName || category.category}
                      >
                        <CategoryGuideLabel name={category.category} />
                        <i className={`fas fa-chevron-right category-chevron ${isExpanded ? 'rotated' : ''}`}></i>
                      </button>
                    )
                  )}
                  {sidebarCollapsed && (
                    <div className="category-title">
                      <CategoryGuideLabel name={category.category} />
                    </div>
                  )}
                  <ul className={`nav-items category-items ${isExpanded ? 'open' : ''}`}>
                  {category.items.map((item) => (
                    <li key={item.key || item.path}>
                      <Link 
                        to={item.path} 
                        className={`nav-item ${isActive(item.path) ? 'active' : ''}`}
                        title={item.fullLabel || item.label}
                        aria-label={item.fullLabel || item.label}
                      >
                        {item.icon && <i className={`fas ${item.icon} nav-item-icon`}></i>}
                        <span className="nav-item-text">{item.label}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            );
            })}
          </div>

          {/* Mobile Navigation - Accordion Categories */}
          <div className="sidebar-nav-mobile">
            {filteredNavigationItems.map((category, catIndex) => {
              const isExpanded = isCategoryExpanded(catIndex);
              return (
                <div key={catIndex} className={`mobile-nav-category ${isExpanded ? 'expanded' : ''}`}>
                  {category.alwaysOpen ? (
                    <div className="mobile-category-header mobile-category-header--static" title={category.fullName || category.category}>
                      <CategoryGuideLabel name={category.category} />
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="mobile-category-header"
                      onClick={() => toggleCategory(catIndex)}
                      aria-expanded={isExpanded}
                      title={category.fullName || category.category}
                    >
                      <CategoryGuideLabel name={category.category} />
                      <i className={`fas fa-chevron-right category-chevron ${isExpanded ? 'rotated' : ''}`}></i>
                    </button>
                  )}
                  <ul className={`mobile-nav-items mobile-category-items ${isExpanded ? 'open' : ''}`}>
                    {category.items.map((item) => (
                      <li key={item.key || item.path}>
                        <Link 
                          to={item.path} 
                          className={`mobile-nav-item ${isActive(item.path) ? 'active' : ''}`}
                          onClick={() => setMobileMenuOpen(false)}
                          title={item.fullLabel || item.label}
                          aria-label={item.fullLabel || item.label}
                        >
                          {item.icon && <i className={`fas ${item.icon} nav-item-icon`}></i>}
                          <span className="nav-item-text">{item.label}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </nav>

        <div className="sidebar-footer">
          {!sidebarCollapsed ? (
            <>
              <div className="sidebar-user-card">
                <div className="sidebar-user-card__avatar">
                  {user?.full_name ? user.full_name.charAt(0).toUpperCase() : 'U'}
                </div>
                <div className="sidebar-user-card__info">
                  <span className="sidebar-user-card__name">{user?.full_name || 'User'}</span>
                  <span className="sidebar-user-card__role">{user?.role || ''}</span>
                </div>
              </div>
              <div className="sidebar-footer__actions">
                <button onClick={logout} className="sidebar-logout-btn" title="Logout">
                  <i className="fas fa-sign-out-alt"></i>
                  <span>Logout</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="sidebar-user-card sidebar-user-card--collapsed" title={user?.full_name || 'User'}>
                <div className="sidebar-user-card__avatar">
                  {user?.full_name ? user.full_name.charAt(0).toUpperCase() : 'U'}
                </div>
              </div>
              <div className="sidebar-footer__actions">
                <button onClick={logout} className="sidebar-logout-btn" title="Logout">
                  <i className="fas fa-sign-out-alt"></i>
                </button>
              </div>
            </>
          )}
        </div>
      </aside>
    </>
  );
};

export default AdminSidebar;

