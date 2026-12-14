-- Общая библиотека становится закрытой. Сохраняем ID, версии и все связи.
UPDATE app.graphs SET workspace_id = '00000000-0000-0000-0000-000000000002'
WHERE workspace_id = '00000000-0000-0000-0000-000000000001';

-- При единственном активном администраторе владелец очевиден. В остальных
-- случаях оператор выбирает аккаунт через pilot-auth.js claim-library.
WITH sole_admin AS (
  SELECT min(id::text)::uuid AS id FROM app.users
  WHERE site_role = 'admin' AND disabled_at IS NULL HAVING count(*) = 1
)
INSERT INTO app.graph_access (graph_id, user_id, role)
SELECT g.id, a.id, 'owner' FROM app.graphs g CROSS JOIN sole_admin a
WHERE g.workspace_id = '00000000-0000-0000-0000-000000000002'
  AND NOT EXISTS (SELECT 1 FROM app.graph_access m WHERE m.graph_id = g.id AND m.role = 'owner')
ON CONFLICT (graph_id, user_id) DO UPDATE SET role = 'owner';
