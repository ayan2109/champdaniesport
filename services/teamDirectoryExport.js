// Express handler for the Super Admin "Export All Teams PDF" feature.
// Mounted in routes/platform.js behind requireAuth + allow('super_admin'); this handler additionally re-checks the
// role from the server-loaded profile (never from anything the client sends).

import { buildTeamDirectory } from './teamDirectoryData.js';
import { renderTeamDirectoryPdf, pdfFileName } from './teamDirectoryPdf.js';

const MAX_CONCURRENT_EXPORTS = 2; // PDF building is memory-heavy; protect the API from stacked exports
let inFlight = 0;

export function createTeamDirectoryHandler({ db, audit, now = Date.now, render = renderTeamDirectoryPdf }) {
  return async function exportTeamDirectory(req, res, next) {
    if (req.user?.role !== 'super_admin') return res.status(403).json({ message: 'You do not have permission for this action.' });
    if (inFlight >= MAX_CONCURRENT_EXPORTS) {
      res.set('Retry-After', '10');
      return res.status(429).json({ message: 'Another team directory export is still being generated. Please try again in a few seconds.' });
    }
    inFlight++;
    try {
      const generatedAt = now();
      const directory = await buildTeamDirectory(db, { now: generatedAt });
      const { buffer, pageCount } = await render(directory);
      const { totalTeams, totalPlayers } = directory.summary;
      if (typeof audit === 'function') {
        try { await audit(req.user, 'team.directory.export', 'teams', { teams: totalTeams, players: totalPlayers, registrationOnlyEntries: directory.summary.registrationOnlyEntries, pages: pageCount }); }
        catch (e) { console.error('[Export] audit log failed', e?.message); } // never block the download on an audit write
      }
      res.status(200).set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${pdfFileName(generatedAt)}"`,
        'Content-Length': String(buffer.length),
        'Cache-Control': 'no-store, private',
        'X-Team-Count': String(totalTeams),
        'X-Player-Count': String(totalPlayers),
        'X-Page-Count': String(pageCount),
        'Access-Control-Expose-Headers': 'Content-Disposition, X-Team-Count, X-Player-Count, X-Page-Count'
      }).end(buffer);
    } catch (e) {
      next(e);
    } finally {
      inFlight--;
    }
  };
}
