import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import PublicHeader from './PublicHeader';
import PublicFooter from './PublicFooter';
import PublicPrevNextNav from './PublicPrevNextNav';
import { loadFontAwesomeWhenIdle } from '../../utils/loadFontAwesome';
import '../../styles/public-a11y.css';
import '../../styles/public-tech.css';
import './PublicLayout.css';

const PublicLayout = ({ children }) => {
  const { pathname } = useLocation();
  const isHome = pathname === '/';

  useEffect(() => {
    loadFontAwesomeWhenIdle({ includeBrands: true });
  }, []);

  useEffect(() => {
    if (isHome) return undefined;
    document.body.classList.add('public-tech-page');
    return () => document.body.classList.remove('public-tech-page');
  }, [isHome]);

  return (
    <div className={`public-layout ${isHome ? 'public-layout--home' : 'public-layout--tech'}`}>
      <a href="#public-main-content" className="public-skip-to-content">
        Ruka hadi maudhui kuu
      </a>
      <PublicHeader />
      <main id="public-main-content" className="public-main" tabIndex={-1}>
        <PublicPrevNextNav />
        {children}
      </main>
      <PublicFooter />
    </div>
  );
};

export default PublicLayout;
