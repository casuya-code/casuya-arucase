import { useLocation } from 'react-router-dom';
import AdminSidebar from './AdminSidebar';
import '../../styles/adminTheme.css';
import '../../styles/tables-sharp.css';
import '../../styles/admin-tech.css';
import { loadFontAwesome } from '../../utils/loadFontAwesome';
import './AdminLayout.css';

loadFontAwesome({ includeBrands: true }).catch(() => {});

const AdminLayout = ({ children }) => {
  const { pathname } = useLocation();
  const studentRegistrationFrame =
    pathname === '/admin/students/registration' ||
    pathname.startsWith('/admin/students/registration/') ||
    pathname === '/admin/students/photos' ||
    pathname.startsWith('/admin/students/photos/') ||
    pathname === '/admin/students/parishes' ||
    pathname.startsWith('/admin/students/parishes/') ||
    pathname === '/admin/subjects' ||
    pathname.startsWith('/admin/subjects/') ||
    pathname === '/admin/score-entry' ||
    pathname.startsWith('/admin/score-entry/');
  const publicPagesFrame = pathname === '/admin/public-pages';

  return (
    <div className="admin-layout">
      <a href="#admin-main-content" className="admin-skip-to-content">
        Skip to main content
      </a>
      <AdminSidebar />
      <main
        id="admin-main-content"
        className={`admin-main-content${studentRegistrationFrame ? ' admin-main-content--student-registration-frame' : ''}${publicPagesFrame ? ' admin-main-content--public-pages-frame' : ''}`}
        tabIndex={-1}
      >
        {children}
      </main>
    </div>
  );
};

export default AdminLayout;

