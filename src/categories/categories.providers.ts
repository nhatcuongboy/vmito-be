import { Provider } from '@nestjs/common';
import { CategoriesService } from './categories.service';

/**
 * Every provider owned by CategoriesModule. Shared with the specs so the
 * Nest testing module wires exactly what production wires.
 */
export const CATEGORY_SERVICE_PROVIDERS: Provider[] = [CategoriesService];
