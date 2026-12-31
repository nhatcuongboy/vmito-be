import { Provider } from '@nestjs/common';
import { CategoriesService } from './categories.service';
import { CategoryAccessService } from './services/category-access.service';
import { CategoryLiveScoringService } from './services/category-live-scoring.service';
import { CategoryMatchLifecycleService } from './services/category-match-lifecycle.service';
import { CategoryRegistrationsService } from './services/category-registrations.service';
import { CategoryPairDrawService } from './services/category-pair-draw.service';
import { CategoryPairDrawPublishService } from './services/category-pair-draw-publish.service';
import { PairDrawNotifier } from './services/pair-draw.notifier';
import { CategoryStageDrawService } from './services/category-stage-draw.service';
import { CategoryGroupsService } from './services/category-groups.service';
import { CategoryGroupMatchesService } from './services/category-group-matches.service';
import { CategoryBracketService } from './services/category-bracket.service';
import { CategorySingleEliminationService } from './services/category-single-elimination.service';
import { CategoryDoubleEliminationService } from './services/category-double-elimination.service';
import { CategoryBracketProgressionService } from './services/category-bracket-progression.service';

/**
 * Every provider owned by CategoriesModule. Shared with the specs so the
 * Nest testing module wires exactly what production wires. Only the
 * CategoriesService facade is exported to other modules.
 */
export const CATEGORY_SERVICE_PROVIDERS: Provider[] = [
  CategoriesService,
  CategoryAccessService,
  CategoryLiveScoringService,
  CategoryMatchLifecycleService,
  CategoryRegistrationsService,
  CategoryPairDrawService,
  CategoryPairDrawPublishService,
  PairDrawNotifier,
  CategoryStageDrawService,
  CategoryGroupsService,
  CategoryGroupMatchesService,
  CategoryBracketService,
  CategorySingleEliminationService,
  CategoryDoubleEliminationService,
  CategoryBracketProgressionService,
];
