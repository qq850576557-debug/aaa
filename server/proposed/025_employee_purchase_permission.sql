-- NULL follows the current department policy; false keeps an explicit revocation.
ALTER TABLE public.account ADD COLUMN purchase_collaboration boolean;

-- Preserve each employee's existing grant when moving from per-project to global access.
UPDATE public.account a SET purchase_collaboration=true
WHERE a.role='employee' AND a.deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM public.project_permission g
    WHERE g.account_id=a.id AND g.workspace_id=a.workspace_id AND g.can_write);
