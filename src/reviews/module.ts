import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/module.js';
import { ReviewsAuth } from './auth.js';
import { ReviewsCatalog, ReviewsCatalogController } from './catalog.js';
import { ReviewsMeController, ReviewsMembersController } from './community.js';
import { ReviewsDatabase } from './database.js';
import { ReviewsFilmController } from './film.js';

@Module({
  imports: [AuthModule],
  controllers: [ReviewsCatalogController, ReviewsFilmController, ReviewsMeController, ReviewsMembersController],
  providers: [ReviewsAuth, ReviewsCatalog, { provide: ReviewsDatabase, useFactory: () => new ReviewsDatabase() }],
})
export class ReviewsModule {}
