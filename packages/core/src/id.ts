import { z } from 'zod';

/**
 * The id of something in fuda, as the database spells it. A UUID reads the same
 * in capitals, but it is compared as text here, and one spelled another way
 * would look like another node: one could be moved under itself.
 */
export const idSchema = z.uuid().toLowerCase();
