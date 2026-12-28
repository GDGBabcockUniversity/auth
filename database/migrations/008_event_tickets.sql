ALTER TABLE event_registrations ADD COLUMN IF NOT EXISTS ticket_code TEXT;

UPDATE event_registrations
SET ticket_code = encode(gen_random_bytes(16), 'hex')
WHERE status = 'registered' AND ticket_code IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_event_registrations_ticket_code
  ON event_registrations(ticket_code) WHERE ticket_code IS NOT NULL;

-- Preserve ticket issuance during a rolling deploy while older service
-- instances still write registrations without a ticket_code field.
CREATE OR REPLACE FUNCTION sync_event_ticket_code()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status = 'registered' THEN
    IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status OR NEW.ticket_code IS NULL THEN
      NEW.ticket_code := encode(gen_random_bytes(16), 'hex');
    END IF;
  ELSE
    NEW.ticket_code := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS sync_event_ticket_code ON event_registrations;
CREATE TRIGGER sync_event_ticket_code
  BEFORE INSERT OR UPDATE OF status ON event_registrations
  FOR EACH ROW EXECUTE FUNCTION sync_event_ticket_code();
