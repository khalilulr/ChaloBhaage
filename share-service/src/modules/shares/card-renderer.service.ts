import { Injectable } from '@nestjs/common';
import { RenderCardInput, renderShareCard } from '../../domain';

@Injectable()
export class CardRendererService {
  async render(input: RenderCardInput): Promise<Buffer> {
    return renderShareCard(input);
  }
}
